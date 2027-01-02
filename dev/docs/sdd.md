# SDD — Upriv

**Language:** English (UI copy: `dev/apps/shared/locales/` — see `LOCALE.md`)

> **Rest layout, storage modes, backups, and export:** [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md). `store/` at rest; lock = close; FUSE/WinFsp (desktop) or in-app file manager (mobile) while open.

> **Folder lists:** the data folder, the unlocked folders, and the backup folders are per-device lists (§3.5). An open vault's files appear in its unlocked folder, `{row}/upriv-unlocked/{vault_id}/` or `{data folder}/upriv-unlocked/{vault_id}/`. Not created at init. See `.agent/AGENT.md`.

**Software Design Document**  
**Product version:** `0.1.0`, the first release  
**Date:** 2026-05-31  
**Companion:** PRD.md, `ARCHITECTURE.md`

---

File sizes in Info, Backups and generated README files use decimal kB, MB, GB and TB. RAM and unlock effort use binary MiB and GiB.

## 1. Architectural overview

### 1.0 Layers (`store/` / `session` / `plain`)

| ID | Rust module | Disk | Session |
|----|-------------|------|---------|
| `store` | `upriv_core::store` | `vaults/<id>/store/` (ciphertext) | — |
| `session` | `upriv_core::session` | — | RAM (`encrypted`), plus the unlocked folder mount once the attach made one |
| `plain` | `upriv_core::vault::plain` | the unlocked folder, `{folder}/upriv-unlocked/{vault_id}/`, while open | only when the sealed storage value and its copy both say `plain_text` |

Portable `.zip` / `.7z` are **export files**, not rest layout. See PRD §1.6 and SECURITY-CRYPTO.

### 1.1 Principles

0. **v1 Linux, Windows, and Android** — the first release, `0.1.0` (PRD §3.5): the desktop app on Linux and Windows (Electron + `upriv-daemon` + `upriv-core`; FUSE on Linux, WinFsp on Windows) and the Android app. Design the virtual-mount layer as a shared trait from day one. Mobile uses the in-app file manager (no FUSE).
1. **Vault = folder + contract** — independent of where the executable is installed.
2. **Two storage modes** — `encrypted` (default) and `plain_text`. Rest is always `store/`. Lock = close.
3. **Core in Rust** — single `upriv-core` crate for all platforms; shared logic between desktop and mobile (FFI). UI layers (React web, React Native) are **presentation only** — no crypto, disk I/O, or session secrets in JS/TS. See `ARCHITECTURE.md` §2.
4. **Settings in files** — `.upriv/app_settings.toml` + per-vault `vaults/<id>/vault_settings.toml`; safe defaults if missing.
5. **Settings that change** — TOML is source of truth; the app re-reads before open/close (not “create and lock”). **Not all** fields are anytime: `[vault].display_name` / `id` only via `vault_rename` while closed; password/KDF while closed. See the mutability table in §3.2.4 and edit-policy.
6. **Fail safe** — never overwrite `store/` without verification; atomic writes. `.7z` is never kept at rest.
7. **Session keys in RAM** — unlock asks for the password once. Lock flushes with those keys. Quit or reboot asks again.
8. **Close = flush session into `store/`** — never pack `.enc` blobs into a `.7z` as rest. Export `.7z` streams **logical** content.
9. **Recovery** — an unclean close leaves an encrypted vault locked: the row reads Locked, and the unlock window says that it was not locked normally. Leftover `plain_text` folder → recovery until the user wipes it. The leftover is not the open session. An import of a new vault that an error, a quit, or a crash cut off once files got in → recovery until the user keeps what got in (the unlock) or deletes the vault. Both header files or both index files dead → rebuild from the vault's own data (§7.4); create from a backup or an export (Backups or New vault) when no key copy opens. No archive-vs-store picker; an unclean close never offers create-from-backup.
10. **Unified states** — `open` (runtime) | `closed` (rest).
11. **Virtual mount** — in `encrypted`, the unlocked folder is not a data folder; I/O goes to encrypted `store/`.
14. **Folder lists per device** — the data folder, the unlocked folders, and the backup folders are lists kept per device; Upriv uses the first folder of the list that works, asked again at each use, and never changes the person's order (§3.5).
12. **Lockfile** — one open per vault at a time.
13. **Crypto standard** — Argon2id + XChaCha20-Poly1305 in `store/`; optional `.7z` export for interoperability (weaker guessing). Do not claim “more secure than 7-Zip.”

### 1.2 High-level diagram

```
┌─────────────────────────────────────────────────────────────┐
│                     UI Layer                                 │
│  Electron + React web (desktop)       │  React Native (mobile) │
└─────────────────────────────┬───────────────────────────────┘
                              │ RPC (upriv-daemon) / native module (RN)
┌─────────────────────────────▼───────────────────────────────┐
│                     upriv-core (Rust)                        │
│ vault │ settings │ session │ paths │ mount │ store crypto │
└─────────────────────────────┬───────────────────────────────┘
                              │
┌─────────────────────────────▼───────────────────────────────┐
│  encrypted (RAM/FUSE)  or  plain_text (unlocked folder) │
└─────────────────────────────────────────────────────────────┘
                              │
┌─────────────────────────────▼───────────────────────────────┐
│  vaults/<id>/store/  +  unlocked folder while open (virtual or plain) │
└─────────────────────────────────────────────────────────────┘
```

---

## 2. Vault state machine

### 2.0 Persisted states (unified — PRD §1.7)

**Central rule:** rest is **`store/`**. Persistence on disk is always **`closed`**. **`open` is runtime only.**

| `persistence` | UI (i18n) | Disk | Modes |
|---------------|-----------|------|-------|
| `open` | `vault.status.unlocked` | session + `store/` | both (`plain_text`: plaintext unlocked folder + `store/`) |
| `closed` | `vault.status.locked` | encrypted `store/` | `encrypted`, `plain_text` |

```text
encrypted / plain_text:
  closed ──open──► open ──close()──► closed
  # never writes a rest .7z
  # plain_text open: plaintext unlocked folder (wipe on close)
```

**Close actions (do not confuse with state):**

| Action | Mode | Resulting `persistence` |
|--------|------|-------------------------|
| `close` (lock) | `encrypted`, `plain_text` | `closed` |

Transient: `closing`, `opening`, `recovery` — do not expose in UI as resting state.

```
                    ┌──────────┐
                    │  CLOSED  │
                    └────┬─────┘
                         │ open
                         ▼
                    ┌──────────┐
         ┌─────────│   OPEN   │─────────┐
         │         └────┬─────┘         │ crash / leftover plaintext
         │ close        │               ▼
         ▼              │          ┌───────────┐
    ┌──────────┐        │          │ RECOVERY  │
    │ CLOSING  │        │          └───────────┘
    └────┬─────┘        │
         └──────────────┴──► CLOSED
```

### Runtime states (per vault)

| Runtime field | Values |
|---------------|--------|
| `session` | `open` \| `closing` \| `recovery` |
| At rest | `closed` only: `persistence.json` holds what the last close recorded and never marks a vault open |

`.upriv/state.json`: `vaults.<id>.session` while app runs.

**`open`:** only when `session == "open"` (lock + mount + key in RAM). Never infer `open` solely because `store/` exists on disk.

**`closed`:** header + index verification on `store/`.

### Critical transitions

**open (v1):**
1. Resolve `<data folder>` (`UPRIV_DATA_FOLDER`, or the first folder of this device's data folder list that answers; the Gate shows Setup or the list when there is none, §3.5.3).
2. Load `vaults/<id>/vault_settings.toml`.
3. Wait for another process to let go of `runtime/<id>.lock` (§2.5), then acquire it — failure → `vault_open_elsewhere`.
4. Unlock (one rule for every caller, SECURITY-CRYPTO): read both header files, try the password on every block they hold (Argon2id from each block's params), and take the first block that opens an index under a pair it may use. A pending password change is settled here (§3.2.3). A failure answers `wrong_password`, `password_outdated`, `password_change_interrupted`, `vault_index_unreadable`, or `vault_header_unreadable`, and writes nothing; only once a header and an index open together are their twins repaired.
5. Verify index / chunk tags needed for the session. Move every file of `data/` no file names to `unclaimed/`, and remove header keys no chunk uses. Empty the rewritten list when `persistence.json`'s `spans_overwritten_save` equals the index's `saves`; then note every file rewritten when no positions list matches the index (§2.10); then remove `store/positions.json`.
6. An unclean close needs nothing more: the unlock opens `store/` as last saved. If a leftover plain-text folder is still there, whatever the mode: wipe it (an open checks for one before the password, `plain_leftover`). If the header or both index files are lost: the rebuild (§7), or create from a backup or an export when no key copy opens.
7. Compare the storage value sealed in the index with its copy in `vault_settings.toml` (§3.2). When they differ the open is a reset and goes on encrypted: the copy becomes the default with `[unlocked_folder] when_encrypted = "off"`, and once that write landed the sealed value is sealed as the default too; the session is marked (`storage_reset`), so no attach mounts a folder for it; the answer carries `storageReset` (`saved`, or `unsaved` when a write failed and the next unlock writes it), the UI shows a toast and moves the row's mode to encrypted, and the log has `vault_storage_reset` (`id`, `saved`). The two are compared again before a folder is attached and before a plain-text folder is filled (`agreed_storage`): a copy something changed while the vault was open gets no folder of either kind (`vault_storage_differs`, `id`), and the next unlock resets both.
8. `encrypted`: the vault opens in the in-app file manager at once. The open never waits for a folder: the desktop then calls `vault_unlocked_folder_attach`, which mounts the unlocked folder — FUSE (Linux) + WinFsp (Windows) — when the vault's switch says so (§3.5.2). Mobile uses the in-app file manager only.
9. `plain_text` (both values say so): walk the vault's unlocked folders on this device, write the plain-text record (§7.1), and stream `store/` into the first one that works (the app asks where before the password while the lists hold none). No FUSE/WinFsp.
10. Update `.upriv/state.json` → `vaults.<id>.session = "open"`.
11. The UI calls `vault_blobs_update`, a job outside the open/close queue: when some key copy is behind the header (`key_copies_due`), the pass makes it the header's (step `updating_key_copies`), then it pads or unpads each blob of the tree as `[security] hide_sizes` says (step `updating_sizes`), then it reads through, a part at a time, each file holding data in a blob a close's rotation found changed on the disk outside Upriv or a vault copy brought in damaged (`persistence.json` `changed_blobs`, §2.9, §5.1), and each file marked `disk_error` (step `checking_files`): a part that does not open marks the file, as any read does, a file that reads to its end loses its mark, and once every one is read the list goes; otherwise it answers at once. It answers `{ keyCopies, sizes, checks }`, each `done` or `waiting`. A close stops it, none starts once a close began, and the next open resumes it.

**close (v1):**
1. Use the open session keys in RAM. Lock does not ask for the password and does not write `vault.header`.
2. Flush the session into `store/` (header + index + chunks), reading `vault_settings.toml` once for the Overwriting mode, the wipe, and the backup. Never pack `.enc` blobs into a `.7z` as rest. After a seal that flushed: take out what it released, and measure the dead spans of the rewritten list (`keys` and `all`). After any seal, build the positions list in RAM (§2.10); after one that did not flush no span is measured, so every rewritten blob is `old`.
3. Decide on the backup, then remove the entry in `state.json` and take the vault lock.
4. `plain_text`: save the folder into `store/`, wipe the files, and remove the folder. Lock starts immediately.
5. `zeroize` password/keys in RAM; stop a running attach and unmount the unlocked folder.
6. The erase step (`vault_close_phase` `erase`, the row reads Overwriting…), only when something waits or a span was found: every item of `erasing/`, then the dead spans; then `store/positions.json`, written whatever was erased (§2.10).
7. If `[backup] enabled`: write a Stored zip of `store/` in `<id>/` as `<stamp>-<id>.zip` to `rotating/` of the first of the vault's backup folders that works (§2.9, no zip password). `skip_unchanged` (default on, **Only when files changed**) skips that zip when vault files match this device's last backup (a close's or Back up now's), the newest zip in the folder in use, or, before this device wrote one, the tree its first open of the vault found (recorded then); `.upriv-workspace.json` is not a change. With `keep_current` (default on, its **Always keep a backup of the vault as it is** switch) unchanged files still get one while no backup in the folder in use, a pinned one too, holds the vault as it is: the store was rewritten since (a password or Unlock effort change, a rebuild), the zips that hold it are in another folder, the ones that held it are gone, or this device has written none yet; the toast says which (`backupReason`, §2.9 Devices). Off writes a zip on every close. A slow drive waits here with no key in RAM. The zip leaves out every released blob still in `data/`.
8. Rotation: the old zips in `rotating/` of the folder in use go through the delete of backups' steps, in the Overwriting mode (§2.10).
9. Record the backup; release `runtime/<id>.lock`.

**Reopen after reboot:** `open` against `store/`; edits from the last successful close are in the ciphertext tree.

### 2.1 Session integrity on close (not a new password)

**Close flushes the open session with the open session keys.** It takes no password, and a typed password is **not** an input to wrap `vault.header`. RF-05 is header/session integrity before backup or flush.

| Situation | Behavior |
|-----------|----------|
| Encrypted vault | Lock with the open session keys; no password field |
| Open `plain_text` | Same flush, then wipe the folder. No password |
| Close now (`vault_close` with `reason=now`) | Same flush with no backup and no rotation. What waits in `erasing/` is removed with no overwrite, the dead spans wait for the next normal close, and the positions list marks the rewritten blobs `old`. `plain_text`: no closing pass; the files are removed with no overwrite. While the marker proves the folder is this session's, everything goes, before the seal so it does not wait for data the disk has not written yet; if the seal fails the session goes back and the next pass fills the folder again. Without the marker, only what the last pass saw goes, and the rest stays for recovery. The next normal close writes the backup |
| Close now on a running close (`vault_close_hurry`) | That close's hurry flag is set: the closing pass, the erase step, the backup zip, rotation, and the overwrite stop where they are, and the partial zip is removed. What waits goes with no overwrite; a zip rotation was erasing stays set aside for the next close. Sealing finishes. `vault_close` with `reason=now` is a close that starts with the flag set |
| Session gone (crash / process exit) | Recovery against `store/` — do not ask a close password to “finish” a dead session |
| First close of a vault created this session | Header already written at create; validate session key |

Related: PRD **RF-05**, **RF-39**; checklist §12. Close does not take a password.

### 2.2 Persistence / integrity

File: `.upriv/vaults/<id>/persistence.json` beside `vault_settings.toml` (outside `store/`).

Sync metadata: `content_hash`, `last_close_ok_at` (case A of §7.1), `index_hash` (the files the index holds, `index_logical_hash`, always written with `content_hash`), `files_bytes` (about what the vault's files hold, from the index in RAM at each close, the create, and the rebuild; rounded up by Padmé while `[security] hide_sizes` is on, since the file reads without the password), `changed_blobs` (the blobs a close's rotation found changed on the disk outside Upriv, §2.9, those the disk could not read in full while a zip was written, §7.1, and those a vault copy brought in damaged, §5.1, by file id, until the pass after an open reads their files through), and the record of the vault's backups: `backup_folders` (one reference per folder outside the data folder that holds its zips: `ref`, `device`, `system`, `path`, `id`; `data` names the data folder), `backups_written` (the zips Upriv wrote, oldest first, each with its folder's reference and the `index_hash` of the files it holds, the only ones automatic deletion touches; a read leaves out a record whose folder is not an Upriv backup folder or whose name is not one zip's file name, logged once per launch per file as `file_read_corrected` with `file=persistence`, a `dropped` count and field paths, SECURITY-CRYPTO), and `last_backups`, one record per device ID about its last finished backup (`index_hash`, `backed_up`, `rewritten`) for `skip_unchanged`. A device with no ID records none. `backups_deleting` records each zip whose delete (or rotation) started, with its mode, until it is gone; `spans_overwritten_save` is the save number of the index whose close overwrote every dead span of the rewritten list, so the next open empties that list (§2.10). Canonical detail: [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md).

```json
{
  "format_version": 1,
  "vault_id": "my-encrypted-notes",
  "display_name": "My encrypted notes",
  "content_hash": "sha256:…",
  "index_hash": "hmac-sha256:…",
  "files_bytes": 1234567,
  "backup_folders": [
    { "ref": "f1", "device": "3e301fc022fc5185e12822bc2a251f64", "system": "linux",
      "path": "/mnt/usb/upriv-my-encrypted-notes-backups" }
  ],
  "backups_written": [
    { "written_at": "2026-05-28T12:00:00.000Z", "name": "20260528120000-my-encrypted-notes.zip",
      "folder": "data", "index_hash": "hmac-sha256:…" },
    { "written_at": "2026-05-28T14:00:00.000Z", "name": "20260528140000-my-encrypted-notes.zip",
      "folder": "f1", "index_hash": "hmac-sha256:…",
      "damaged": ["3f0c8d52-6f6e-4b53-9d0a-6f2f8f0f6a11"] }
  ],
  "last_backups": {
    "3e301fc022fc5185e12822bc2a251f64": {
      "index_hash": "hmac-sha256:…",
      "backed_up": true
    }
  },
  "last_close_ok_at": "2026-05-28T14:00:00.000Z"
}
```

(No field records a state: a vault at rest is closed, and `open` is **never** persisted — runtime session only.)

**Rules (`upriv-core`):**

| Condition | Action |
|-----------|--------|
| Unclean close of an encrypted vault | Closed, with `uncleanClose`: the row and the unlock window say so (§7.1) |
| Leftover `plain_text` folder, or a record of one | `recovery` |
| `content_hash` differs from both header files + the primary sealed index | Closed, with `uncleanClose`. Unlock opens that `store/`; close records its hash. A header file put back from an earlier time, the primary or the copy, shows here before any unlock. Both index files gone under a header that is there counts as a difference. A missing hash or any other read error while hashing is no difference |
| Header unreadable or older than the blobs | `recovery` when no header file reads, else `uncleanClose`; the unlock answers `vault_header_unreadable` and offers the rebuild (§7.4), which reads the header back from the key copies; a new vault from backup only when no key copy opens |
| Both index files unreadable, header opens | Closed, with `uncleanClose`; the unlock offers the rebuild (§7.4), or a new vault from backup |
| A password change pending (a crash in it) | `recovery`, with a line saying so; the unlock asks for the new password (§3.2.3) |
| A file's data missing or failing its tag | That file is marked and kept; vault still opens (§7.1) |
| Successful close | Update `content_hash` + `last_close_ok_at` |
| Any write of a header or index file of a closed vault (a change, Finish, the rebuild, a twin repaired by an unlock) | Update `content_hash` in the same step, so the row stays as it was |

Related: PRD **RF-47**, **RF-48**, **RF-57**, §3.4.

### 2.3 Close action

Lock is always **close** (flush the session into `store/`).

| Action | `encrypted` | `plain_text` |
|--------|-----------------|---------------|
| `close` | `closed` | `closed` (wipe the plaintext unlocked folder) |

Related: PRD **RF-53**, **RF-53b**.

### 2.4 Virtual mount (the unlocked folder)

**v1:** mount implementation **Linux (FUSE) + Windows (WinFsp)**. DocumentProvider (Android) in later phases (PRD §3.5).

**Invariant:** in `encrypted`, **never** create persistent regular files in the unlocked folder on the vault volume.

**Attach.** The open never waits for the folder. After `vault_open` succeeds, the desktop calls `vault_unlocked_folder_attach` for that vault, outside the one-at-a-time open/close queue (`useVaultPipelineRun`): a job (`newJobId()`, no time limit, the folder lane) that walks the vault's unlocked folders (§3.5.2), makes `upriv-unlocked` with its `.upriv-folder.toml` when needed, mounts in the first one that works, and answers `mounted` (with `switched`, shown as a toast, when that is another folder than last time), `off` (the vault's switch is off, or this device mounts no folder), `needs_confirmation` (with the folder's `path` and `class`: the switch or that folder is not approved for this device inside the sealed index, so nothing was mounted or written; see Destination approval, §3.5.1), `driver_missing`, `unset`, `unavailable` (no folder of the lists works; the vault stays open in the file manager), or `failed` (the mount failed for a reason that is not the folder's). Core alone decides whether a folder is wanted. The mount goes on record in `state.json` before it is made, so a crash cannot leave a folder nobody lets go of: the close forgets it once the mount is gone, before `upriv-unlocked` goes, and the next listing or unlock lets go of one a crash left. Whoever records a new mount holds the vault, so one still on record, or another device's, gives way to it, unless it is still in this system's mount table. Another Upriv can have a vault of the same name, from another data folder, in the same place: a folder a running Upriv serves (`mount::is_served`: its mount is there and answers, while one whose Upriv ended does not; the mount table is asked by the path as written and by the real place, where a link led to the folder) is never mounted over, detached, or removed, and that attach answers `failed`. A mount that fails says so in the log (`vault_mount_failed`: `id`, `reason`). Meanwhile `vault_fs_os_path` answers `attaching`, and Open unlocked folder shows once the folder is there. A close stops the attach first (`job_stop`), none starts once a close has begun, and a quit stops it at once. When `[unlocked_folders] when_encrypted` turns on, the desktop also calls it for every open encrypted vault (`useAttachWhenFoldersTurnOn`); a vault whose attach runs already is left to that one. Phones never call it.

**Linux mount:** a file deleted while a program still has it open is gone for that program too, where a disk of Linux would keep it until the program closes it. The file system reports the space of the drive that holds the data folder. The FUSE root exposes an empty `.nomedia` that is not a vault file, so Tracker does not index the tree while it is open. A real `.nomedia` in the vault is that file instead. While that folder is mounted, on `OPEN_PURGE_INTERVAL` in the thumbnail module, and again when the mount is detached, Upriv overwrites freedesktop thumbnail-cache PNGs whose `Thumb::URI` is under the mount (a `tEXt` chunk from GNOME; from KDE also a `zTXt` or `iTXt` one, unpacked up to 64 KiB), syncs that write, then unlinks them (one random pass, the same wipe as §2.10; flash is best-effort). Detaching a leftover Upriv mount does the same purge once, so a killed session does not keep those previews. The cache is outside `store/`. The scan starts and returns at once, with a file-count and time budget, so a bad cache cannot hold close, open, or unmount. A finished wipe of one or more previews writes one info line (`vault_thumbnail_wiped`, with the count and no path). A problem is one warning (`vault_thumbnail_purge_failed`). Neither fails the close or the unmount. A vault with no OS folder does not run this sweep. A preview that loses its name between sweeps is `mount/preview_holds.rs`' work: when a file changes, the file manager renames the new preview over the old one, whose bytes would stay on the disk. While a folder is watched, a thread watches the size folders of the cache (inotify) and keeps a handle open on each preview of the folder's files, at most 256; once one has no name anymore, it is overwritten and flushed through that handle. GNOME also draws each preview in `/tmp/gnome-desktop-thumbnailer-*/` and deletes it there with no overwrite. That file names no source, so while a folder is watched every one of them is held and overwritten the same way, unless `/tmp` is in RAM. A preview that still has its name is left to the sweep, since the file manager would only draw it again.

**The folder's own date (Linux and Windows).** The index keeps no date for the vault's top folder, so the mounted folder answers the time it was mounted.

**Windows mount.** The volume is `WinFsp.Disk` on the directory the user chose. `WinFsp.Net` cannot mount on a directory: Windows only allows a drive letter for a network file system. Every file and folder answers one security descriptor (`mount/access.rs`), made from the process token before the volume is created: the account that opened the vault owns it, and only that account, SYSTEM, and Administrators have access, as in that account's Documents, with a protected DACL. WinFsp checks every open against it, so another account is refused through the junction and through the volume's own device name alike. A volume whose descriptor cannot be made does not mount: the attach answers `failed`, which is not the folder's failure, and the vault stays in the in-app file manager. A change of permissions is accepted and kept by no file, so an app that saves through `ReplaceFile`, which copies the old file's permissions to the new one, still saves. A disk folder would normally let Explorer build content thumbnails, so each file reports `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`. That tells the shell that reading the bytes is a fetch, and Explorer does not open the file to draw a preview. The mount refuses `Thumbs.db` in any case, and it refuses Windows device names (`CON`, `NUL`, `COM1`, and the same with an extension). `%LocalAppData%\Microsoft\Windows\Explorer\thumbcache_*.db` is not opened for a mount, which leaves nothing there, and is never deleted: that would wipe every thumbnail on the machine. Only a plain-text folder's own entries are overwritten in it (§9.5). The Linux freedesktop scanner does not run on Windows, and the periodic sweep is a no-op there, so it does not log `vault_thumbnail_purge_failed` on each interval. WinFsp creates that directory and returns `STATUS_OBJECT_NAME_COLLISION` (`0xC0000035`) when the name already exists. An existing empty directory is removed first; a directory that already has files is left in place and the mount fails. A canonical `\\?\` path is passed as a plain directory, because WinFsp treats `\\?\C:` as a Mount Manager path. The Windows setup and the portable exe carry the official unmodified WinFsp installer. Upriv asks to install it when encrypted vaults' unlocked folders are turned on, and when an attach answers `driver_missing`, then attaches again once it is installed. Declining leaves the switch unchanged, or the vault in the in-app file manager, with a notice and a button to try again. A missing DLL is `driver_missing`, never a folder failure, so it ends the walk. The folder is a directory junction (`FSCTL_SET_REPARSE_POINT`). exFAT and FAT return `STATUS_NOT_IMPLEMENTED` (`0xC0000002`): the mount fails with `vault_mount_unsupported`, which is the folder's failure (`unsupported`), so the attach goes on to the next folder of the lists; with none left the vault stays in the in-app file manager. A row on such a drive shows a warning in its status. Ciphertext can stay on the original disk; only the unlocked folder needs the other location. A WinFsp drive letter would not need the junction. That fallback is not implemented. Uninstalling Upriv leaves WinFsp installed. A name matches without its ASCII case and keeps the stored spelling; where a folder holds two names that differ only in case, each one is found by its own spelling. The volume reports the size and free space of the drive that holds the data folder. Explorer extra-large-icon behavior still needs a machine that has WinFsp installed; it was not confirmed here.

**macOS mount (not built yet).** Shipping that mount includes thumbnail cleanup for that OS. Do not reuse the freedesktop PNG scanner. Do not wipe a global cache. The same rules apply: only while that vault's OS folder is mounted, on `OPEN_PURGE_INTERVAL`, and once more when the folder is detached; the work returns immediately; one info line with a count and no path when something was removed; one warning when the cleanup cannot finish; close and open still succeed. One overwrite plus sync plus unlink where the cache is a normal file. Flash stays best-effort.

**macOS, when a mount exists (macFUSE or FSKit).** Finder and Quick Look store previews under the per-user Darwin cache directory, `com.apple.quicklook.ThumbnailsAgent/com.apple.QuickLook.thumbnailcache/` (`index.sqlite` plus `thumbnails.data` on current macOS). That is not one PNG per file. `qlmanage -r cache` deletes every Quick Look preview on the Mac and must not be called. From Mojave onward that cache sits in a DataVault, so another process may be unable to edit it. `.metadata_never_index` is the Spotlight analogue of `.nomedia`. It does not clear Quick Look. Finder also keeps recently shown thumbnails in memory for about two or three days; that copy is outside this wipe.

Steps for the macOS mount:

1. Add `.metadata_never_index` at the mount root the same way Linux adds a synthetic `.nomedia`: not a vault file, and a real vault file of that name wins. That only addresses Spotlight.
2. Confirm whether the mount can be kept out of Quick Look (a mount flag or a file Quick Look already skips). Confirm with a picture on the mount, icon view, and Space.
3. If previews are still written, delete only the rows and bitmap bytes for this mount's paths from `index.sqlite` and `thumbnails.data`. Overwrite those bitmap bytes before the space is reused. If the DataVault or the packed data file makes a per-path delete impossible, stop. The mount must then prevent Quick Look from reading the folder. Do not call `qlmanage -r cache`.
4. Use the same lifetime, worker, `OPEN_PURGE_INTERVAL` period, detach pass, log lines, and 30-second stuck warning as Linux. Windows does not edit `thumbcache_*.db`; its sweep is a no-op.

**iOS and Android** have no OS folder for an encrypted vault. The in-app file manager does not write these caches. Do not add a sweeper there. Android `.nomedia` matters only for files on shared storage, which this mode does not use.

**RAM:** session serves decrypted bytes from RAM; the full unlocked vault working set must fit available memory (see **`warning.encrypted_ram`** and §3.2.2).

```
App / Explorer  →  unlocked folder/nota.txt  (logical path)
                        ↓ FUSE / WinFsp / DocumentProvider
                   CryptoLayer::read/write
                        ↓
                   vaults/<id>/store/data/….enc   (only persistence)
```

- Read: decrypt stream → RAM → caller.
- Write: caller → encrypt stream → chunk in `store/` (**write-through**).
- The vault's folder under `upriv-unlocked` is the mount point while attached; after `close()` it is unmounted and removed, and `upriv-unlocked` goes with its ID file when its last vault folder goes.

**Write-through invariant (RF-49b):** each `write()` on the mount puts its encrypted chunk in `store/` before it returns; plaintext never waits in RAM for close. A file or folder made through the mount, and a resize (a truncate, an open that empties the file, a Windows end-of-file change), wait with the writes in one batch; they show through the mount at once. The sealed index that names the batch is written on `fsync` (a file's, a folder's, or the volume's), with any other committed change, after 64 MiB of pending writes, and at the latest about 2 s after the batch's first change. Closing a handle seals nothing of its own. Until the seal the sealed index still names the previous tree and bytes, and no later write overwrites them, so a crash loses at most that batch and never a sealed file: a file made in it is not in the tree after the next unlock, and its blob is unclaimed with no name, since a blob made through the mount gets its first record at the seal. Deletes and renames through the mount seal at once. Batching keeps a large copy from resealing the whole index on every file and every write.

| Event | Minimum guarantee |
|-------|-------------------|
| App writes, makes files or folders, or resizes | Encrypted chunks in `store/` at once; the tree shows the change at once |
| `close` on handle | Nothing of its own: the batch's seal comes within about 2 s |
| `fsync` on a file or a folder (OS/editor) | The whole batch sealed, on disk, before it returns |
| Changes, then no seal for about 2 s | Same as an `fsync` |
| Vault close | Global flush of session into `store/` |

**Seal outcomes.** Before the index names new bytes, the seal flushes every blob written since the last seal, then each shard folder (`data/<hh>/`) that holds a new blob, each once, then `data/`, which names the shard folders, when one of them is not yet known to be named on the disk. A shard folder is known once a flush of `data/` that came after it existed succeeded, so a session flushes `data/` at most once for each shard folder, whoever made it; an import's flush of each file before the index names it follows the same rule. Shard folders the take-outs empty are removed by the close, after the session. Storage-access folders are not flushed. A blob whose flush failed is never flushed again: before the next seal its files are copied to a new blob with a flush of its own, a file already marked included. A chunk the copy cannot read takes a slot of zeros under a new version, whose tag never checks out, so the copy keeps every readable part where it was, the damaged part stays damaged, and the file is marked. A folder whose flush failed counts the same way for every blob staged under it. A save of a single change flushes its blobs with the session's staged ones, so a failure there is remembered too. When a copy cannot be flushed either, the disk is failing: the timed retry of the seal stops copying (`vault_blob_copy_unflushed` is logged), and the next change that seals (a save, an `fsync` through the mounted folder, the size cap) or close copies again, so a large file is not rewritten every half minute. A seal then writes the primary index (the commit), then the index copy, each as a temp file, `fsync`, rename, and a flush of the `index/` folder. An error before the primary is in place leaves both files as they were, so a save that failed never comes back at a later unlock; once it is in place the save stands, whatever becomes of the copy. A flush that fails is not retried, because a second `fsync` can report success for data the first one lost; once the primary's folder flush failed, the seal is unflushed whatever the copy's flush says.

| Outcome | Meaning | What the session does |
|---------|---------|------------------------|
| Error | The primary index is still the previous one | Undoes its change in RAM and deletes the blobs it made |
| Unflushed | The new primary is in place, but the previous index may still open: a power cut may bring it back, or the copy could not be written and holds it (`vault_index_unflushed`) | Keeps the change, and keeps every byte the previous index names — superseded blobs, retired files, rewritten spans — until a later seal flushes. The blobs it let go are listed in the index (`released`, each with its layout), which is written again at once with the list; when that write flushes they are taken out at once, and otherwise a session that ends first, its close included, hands them to the next: that unlock leaves them in `data/` instead of setting them aside, and its first seal that flushes takes them out. The close's backup leaves them out |
| Flushed | The new index is on disk | Takes out the released blobs by the Overwriting mode (§2.10) |

Creating a store needs a flushed index, and a password or Unlock effort commit that lands its file counts as done even when the folder flush fails.

**Written and gone.** Before each seal, every blob written since the last one has to be there, as long as its file's chunks need, and one whose flush failed has to read back. A file whose newest chunks are gone (a drive that lost contact, another program) takes the entry the last sealed index holds for it, and one that index does not hold is marked `missing`, so no index names lost bytes and no blob that still holds a whole file is released. The log says `vault_writes_lost` (`id`, `kept`, `marked`), and a file notice (`changes_lost`) tells the person. A single change whose own bytes are gone fails and is undone instead. A plain-text folder may still hold what was lost, so the next pass reads those copies against the store again and saves the ones that differ (`read_copies_again`); when the last pass of a close finds the loss, one more pass runs, and a copy that one does not save either stays in the folder, with the vault in recovery.

**Renames** (`upriv-core` `renames.rs`). A rename reaches the drive later than it answers, so one whose file is the only copy, or that something else is deleted for, counts once it is flushed (`Renames`, `rename_durable`): the backups (written, moved, named, pinned, set aside), an export's last step, the blobs that move to and from `unclaimed/` and `erasing/`, a vault's folder with its backups, and every file Upriv replaces atomically (the header, the index, settings, records: a temp file, its flush, then the rename). The flush covers the folder the file left and the one it went to, and on Linux FAT and exFAT the file or folder itself by its new name, since those drivers write its size and place into the new entry only when it is written back, about 30 seconds later, whatever the folder's flush did. Windows renames with write-through, and there and in a storage-access folder the file is flushed by its new name. A drive unplugged once the work counts as done holds the file under its new name.

When that flush fails, nothing is deleted, rotated, or let go of for it, and the flush is not tried again. An export goes back to its partial, which goes; a vault's rename, an import's backups, and a put-back are undone; a new backup and a backup's new name stay, with their records, and answer the error. The plain renames of `host_fs` (`rename_unflushed`, `replace_unflushed`) are for a name a later flush covers or that may be lost: a plain-text folder's copies (the vault holds the files), a log's archive name, the check file of a folder. A folder that offers neither an exclusive rename nor a hard link checks the name and then renames.

**A file another program holds.** Windows refuses to rename a file, or a folder with one in it, while another program has it open, as an antivirus or a backup does for a moment. Each group of renames tries again every 50 ms for 2 s in all, then answers `file_in_use`, whose text says to try again in a moment. A file the other program shares with nobody cannot even be opened, and answers the same at once (`host_fs::is_held`). A plain-text folder's copies wait for the next pass instead.

**Do not confuse:** read cache in RAM ≠ authoritative copy; on-disk authority is always `store/` after committed write.

**Required tests:** write via mount → no plaintext in the real unlocked folder → ciphertext present in `store/` before vault close.

Related: PRD **RF-49**.

#### 2.4.1 Encrypted store — file and folder names (forensic resistance)

In `encrypted`, **logical paths must not appear in plaintext** under `vaults/<id>/store/` on HD/SSD. Forensic inspection of the tree alone must not reveal what each blob represents (e.g. `passwords.txt` vs `photo.jpg`).

**On-disk layout (example):**

```text
store/
├── DANGER-DO-NOT-EDIT.md
├── header/vault.header       # format + the keyring: generation, KDF params, key ids, since, wrapped keys; `change` while a password change is pending (no cleartext tree)
├── header/vault.header.copy  # same bytes; spare for a damaged primary
├── index/root.idx.enc        # encrypted directory tree (paths + metadata, each chunk's offset, version, and key id)
├── index/root.idx.enc.copy   # same bytes; spare for a damaged primary
└── data/<hh>/<file_id>.blob  # one ciphertext file per logical file (<hh> = first two hex digits of the id): a 4096-byte key copy, the chunks from 4096, then recovery records
```

Every blob's key copy is the header block it was written under, byte for byte, so the password opens any blob alone and the rebuild can read back a lost header. A chunk's version is derived from its nonce.

**Crypto (see [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md)):**

| Layer | Cipher | What it protects |
|-------|--------|------------------|
| Content blobs | `XChaCha20-Poly1305` (default) | File bytes |
| Path / name index | `AES-SIV` (`name_cipher`) | File and folder names, tree structure |

**Rules:**

- Never persist logical paths as human-readable filenames under `store/data/`.
- Index updates are write-through with content (same session key).
- An open session holds the index as its list of nodes plus a lookup table keyed by a hash of each path, so finding a file is one probe at any vault size. Every change to the list goes through the index's own methods, which keep the table in step; a rewritten file keeps its place. Each chunk version is held as its 8 bytes and written as 16 lowercase hex digits.
- Reading an index checks its tree in the same pass that builds the table: every path is a valid store path (no empty, `.` or `..` part, no leading `/`, `\` or NUL), one node holds it, the folder above it is a folder node, and no two files name one blob. A tree that breaks one does not open, like a file whose tag fails: open uses the other index file, and a vault whose two files both break goes to the rebuild (§7.4). A chunk whose key id is not 0 and is not in the header's keys (or a pending change's) breaks the tree too. Every edit keeps these rules, and each save in debug test builds proves it.
- Zeros a file gains (a truncate that grows it, a write that starts past its end) are written as ciphertext. Before writing them, core asks the drive that holds `store/` for room and refuses with a full-drive error when it has too little, so one small request cannot fill the drive. Appending data does not ask. The mounted folder answers a full drive as `ENOSPC` (Linux) or `STATUS_DISK_FULL` (Windows), whether core refused or the drive did. A storage-access folder does not report its room; there the writes fail when it fills.
- Logical names are visible only in the **virtual mount** / in-app file manager while the vault is **open** (session), not as durable plaintext on the vault volume.

**Portable `.7z` export:** `[seven_zip] encrypt_file_names = true` by default — names hidden inside the export file too. Disabling it is a deliberate downgrade (UI warning). Export is not rest layout.

Related: PRD §3.3.1, **RF-45**, **RF-49**, **RF-49b**.

### 2.5 Lockfile

- Path: `.upriv/runtime/<id>.lock` (PID + device + timestamp). The device is this device's ID, or the run's while the ID is unknown; only the file lock decides whether a holder is live.
- Acquire at start of `open()`; release on `close()` and in crash recovery (optional stale TTL).
- A second `open` while another process holds the lock waits for it (below). Work on a closed vault refuses instead (below).
- The app can always close. When it goes away without `app_shutdown` (a crash, a kill, or closing it again during a quit), the daemon sees stdin end or a write fail, closes every open vault the way `app_shutdown` does, and exits.
- A system shutdown, restart, or log-off is Close now. Electron asks the system to wait (`query-session-end` on Windows, the power monitor's `shutdown` on Linux and macOS), closes the vaults through `app_shutdown` with `now`, and exits. On Linux and macOS the system also signals the daemon at the same moment as the app; the daemon lives until the app ends its stdin, and one signalled with `SIGTERM` or `SIGHUP` closes what is still open as Close now even when the app went down first without asking. On Windows the daemon takes the last shutdown level, so the system ends it after the app. How long the system waits is its own choice, and a vault it cut short is an unclean close (§7.1).
- A normal quit also waits, up to 2 minutes, for what the closes left to a thread of their own: the previews, Trash items, and recent-file entries the system kept of the vaults' files (`trace_cleanup.rs`). Quit now ends that wait at once, and its window says that some of those previews may stay readable.
- The quit dialog's Quit now sends `app_shutdown` with `now`: the same close as `vault_close` with `reason=now`, on every open vault. Electron gives it `SHUTDOWN_NOW_TIMEOUT_MS` (30 s), then stops the daemon. A vault it did not reach is an unclean close (§7.1), and a plaintext folder stays for recovery. `app_shutdown` waits for a close already running on another thread. With `now` the daemon hurries from stdin before the call reaches the close lane (`hurry_shutdown`: running jobs stop, running closes hurry, the rest close the Close now way), so Close now never waits behind a long close. Before the quit dialog shows, Electron asks whether a vault is open and the UI language at the same time, each within `QUIT_PROBE_TIMEOUT_MS` (3 s); a daemon that does not answer in time counts as having a vault open, so the dialog still asks. The native dialog offers **Wait and quit**, **Quit now** and **Cancel**. Quit now sends a numbered request to the current renderer. Only a matching reply can start immediate shutdown. An unresponsive window gets a native fallback.
- The quit closes every vault inside that one `app_shutdown`, so the window runs no close of its own. While it does, the window asks `vault_close_phase` (a light call, answered beside the quit) once a second for each vault it closes (those open when the quit starts, and any an open still running then unlocks before the quit reaches it), and each row and the quit window show it: Queued… until the quit reaches the vault, then Closing…, Backing up…, Deleting backups…, and Closed. Each row offers Skip backup while queued or locking and Stop while writing its zip. Both use `vault_close_hurry` with `backupOnly` for that vault. Sealing, overwriting and other vaults continue. With no vault open, the window offers **Quit now** while work runs. With neither work nor vaults, it says Upriv is quitting and offers **Quit now** once the quit lasts longer than a moment. Confirmation names only the work still running and the vaults open.
- `open()` first waits for another process to let go, with no time limit, so a new launch opens the vault once the previous daemon is done, backup zip included. Only one Upriv runs, so that holder is the core of an app that went away. The open's job is not started meanwhile: the row shows Queued with no clock, and `vault_open_waiting` is logged. Stop, or a quit, ends the wait, and the job then refuses to start; so does a malformed job id, at once. In the daemon every open makes that wait on an `upriv-open-wait` thread of its own before it joins the unlock lane, so opens and creates of other vaults never queue behind it, and a lock on a drive that hangs holds nothing else.
- Work on a closed vault holds the same lock from its first read of the vault to its end (`hold_vault`), so no other Upriv opens or changes the vault halfway: a password, Unlock effort, or Storage change, a rebuild, an export, Back up now, a rename (under both ids), a delete, an import of the vault's own folder, and the delete, pin, rename, and move of its backups. While another process holds it, that work refuses with `vault_open_elsewhere` (the previous session is still closing the vault, and its close writes and prunes those zips). Export data folder holds every vault's lock, and refuses with `data_folder_export_busy` while another process has one. A backup export holds the lock only while it takes its zips. A folder the list brings back (§3.2.4) is held the same way.
- The process keeps a table of the locks it holds (`lockfile.rs`), since the system reads its own flock as it reads another's: its own is never taken for another process's (`vault_held_elsewhere`), and work that runs together on one vault shares it. Only a session or a delete makes a vault live: while other work holds the lock, an unclean close still shows (§7.1).
- Testing a lock takes its flock for a few microseconds. An acquire that meets a held flock tries again for about 100 ms before it reports `vault_open_elsewhere`, so such a test never makes an open fail; a live holder keeps the flock far longer. It waits the same way for a lock file on its way out (on FAT32 and exFAT, Windows keeps a removed file's name while any handle of it is open), and a lock this process is letting go of does not count toward that time.
- A lock the system cannot test (an error other than "held", such as `ENOLCK` on a network share with no lock service) counts as free for the open's wait, since taking it fails the same way and no session can hold it; for the same reason work on a closed vault goes on without a lock the system does not give, there or on a disk that takes no writes. Recovery counts it as held, so it never takes over a plaintext folder a live session may use.
- With the lock in hand, `open()` removes any `.zip.partial` backup a killed process left with a record. A killed daemon also leaves an unclean close (§7.1).

Related: PRD **RF-54**.

### 2.6 `.7z` export

- Close flushes `store/`. It does not pack a `.7z`.
- Portable `.7z` export is a separate action. `upriv-core` packs it in process with `sevenz-rust2` (logical content in RAM, streamed from `store/` one chunk at a time; ciphertext only on disk). No `7zz` binary, no `-p` on a command line, no plaintext temp directory. Detail in §5.1.
- If RAM is not enough for that pack, return `InsufficientRamExport` and do not spill a decrypted tree.
- Never use an unlocked folder as export staging.

Related: PRD **RF-45**, **RF-50**.

### 2.7 Swap minimization

- Decrypt/encrypt buffers and the `OpenSession` keys: `zeroize` on drop. The KEK and each keyring key with its layer keys sit in a page of their own locked in RAM (`LockedPage`: `mlock` / `VirtualLock`, best-effort, Linux `MADV_DONTDUMP`), so swap does not take them while the lock holds; other buffers are not locked, and hibernation writes every page, so swap and hibernation can hold the rest (RF-51).
- Crash dumps: the daemon writes none (no core dump on Linux and macOS, no Windows error report). On Linux, Electron main writes 0 into the `coredump_filter` of itself and every process under it when the app is ready, and each process they start afterwards inherits it, so a dump of the window's processes (and of the programs Upriv opens) holds none of their memory. On Windows, Windows Error Reporting may keep part of a window process's memory; on Android, a native crash leaves a tombstone with small parts of memory in the system's own storage.
- Document: **do not** guarantee total absence of swap on Windows/macOS without elevated privileges.
- Future strict mode: discourage hibernation while vault open.

Related: PRD **RF-51**.

### 2.8 Who can open the files

The desktop checks the driver on opening settings or the create wizard. The current system selects FUSE on Linux and WinFsp on Windows independently of the device ID. The Linux `.deb` omits `fuse3` from Depends and Recommends. A missing driver at unlock leaves the saved switch and device lists intact. Dismissing the installer keeps this session in Upriv, and a successful installation retries the mount. A choice that needs a missing driver shows an explanation and an Install button in its card. Only the button calls the installer. The selected card reports whether the driver is available after the request. If the request fails or the driver remains unavailable, the card gives a next step and keeps Install available. A draft change that enables the folder waits for the driver before Save or Create. A saved setting from another device leaves unrelated changes available.

For an encrypted vault, its unlocked folder switch decides (`[unlocked_folder] when_encrypted`, following `[unlocked_folders] when_encrypted` while `inherit`). Off keeps the open vault in Upriv. On places a folder on this computer while the vault is open, and any app that can see that path can read the files. A plain-text vault always writes real files into its unlocked folder. There is no second policy for “only Upriv” on top of an open folder, and no mount-layer block on copies to Desktop, USB, or temp.

Other accounts of the computer are kept out. Linux FUSE lets in only the user who mounted the folder. On Windows the WinFsp volume answers one security descriptor for every file and folder (§2.4): the account that opened the vault owns it, and only that account, SYSTEM, and Administrators may open anything. On Linux and macOS, `.upriv` with every folder Upriv makes inside it, `upriv-unlocked` with every mount point, the backup folders Upriv makes in a row (`upriv-backups`, each `<id>` in it, and their `rotating` and `saves`), and a plain-text vault's folder with every folder in it are owner-only (`0700`) when Upriv makes them (`host_fs::create_dir_private`); a folder already there keeps its mode. Every file Upriv makes there is owner-only (`0600`, the default of `host_fs`): settings, records, logs, locks, blobs, backup zips, the data folder list, and the files of a plain-text folder. An encrypted file the person takes out (a store `.zip`, a `.7z` with a password, a backup export, Export data folder) takes the mode the system gives a new file (`OpenOptions::shared`); the plain-text `.zip` and a `.7z` with no password hold readable files and stay owner-only. On Windows a plain-text vault's folder has an access list that names only the current user, and everything in it inherits that. Everything else Upriv writes on Windows takes the rights of the folder above it: inside the user profile only that account has access, while on a second drive, or beside a portable copy, every account of the computer can usually read the files, and signed-in ones can change them. There the data folder shows ciphertext and settings to them, and an export with no encryption shows its files, so its place is inside the profile.

Related: PRD **RF-52**.

### 2.9 Backups (UI)

- Entry: **`action.backups`** button on vault row (PRD §3.7.2) → **modal** (not separate page).
- **Backup folders** (`folder_list/backup.rs`, `vault/backup_folder.rs`): per-device lists (§3.5). The app's list (`[backup_folders.devices.<id>]` in `app_settings.toml`) holds rows and Default folder; a vault's (`[backup.devices.<id>]` in `vault_settings.toml`) holds rows, As App settings, and Default folder. Default folder is `upriv-backups/<id>/` beside `.upriv` (`DataFolder::backups_dir`), made with the first zip and moved along by a rename of the vault. A row, the app's or a vault's, resolves to `<row>/upriv-backups/<id>`, and one that is an `upriv-backups` itself to `<row>/<id>`. Choices that lead to one folder count once, at the place of the first (`chain`). Two vaults with one id, of two data folders or one made after the other was deleted, share that folder, and each lists, rotates, and deletes only the zips that carry its identity. In the data folder a rename moves only the renamed vault's backups: a zip in its folder that another vault wrote stays.
- **After a rename** (`vault/backup/follow.rs`): a folder on record whose last part is not the vault's id waits for the new name. While it waits it is the vault's folder there: its backups are listed, a close counts them, and its old name is taken for every other vault (§3.2.4). It takes the name in the job the app starts after each rename that changes the id (`backup_follow_rename`), at the start of the vault's next backup, and when the person confirms that old name for another vault. Only the device that wrote there moves it. The folder is renamed whole when everything in it goes and nothing stands at the new name; otherwise each zip is renamed on its own, under the next free name where its own is taken, and a folder left empty goes. Every step is a rename on one drive, and one write of `persistence.json` names what moved: a stop, a failure, or a write that does not land puts back what moved of that folder. It goes on waiting while its drive is away, its drive cannot hold the name, it refuses the rename, or a zip or a delete there is not finished. A backup that is not on record here (`onRecord` false: another data folder wrote it, or a person put it there) stays, with the file notice `backups_stayed`, unless **Take them too** was on. The job waits for a copy, a close, or a backup that works on the vault's backups; a backup waits only for a move that already runs.
- **`rotating/` and `saves/`** (`folder_list/backup_dirs.rs`): each backup folder holds `rotating/`, where a close writes its zip and rotation deletes the oldest, and `saves/`, where nothing is deleted on its own: `saves/` takes a pinned backup, a named one, Back up now's zip, and each close's while the vault keeps every backup. Upriv makes `rotating/` with a `README.md` that says so (`paths/ROTATING-FOLDER-README.md`): written with the folder and never again, never over a file of the person's, and no backup waits on it. A zip the person moves to `saves/` by hand is pinned from then on, and one put into `rotating/` that Upriv did not write stays (Retention below). A zip loose beside the two folders is no backup. Once a vault is done with a backup folder (its delete, or a rename that takes the zips along), each of the two goes when no zip and nothing of the person's is in it: the README goes with it only while its bytes are Upriv's text.
- **Where each zip goes:**

  | Zip | First place | If that fails | Afterwards |
  |-----|-------------|---------------|------------|
  | Close | `rotating/` of the folder in use (`saves/` while `retention` is `keep_all`) | The same in the next folder of the list that works | Retention, in `rotating/` of the folder in use only |
  | Back up now | `saves/` of the folder in use | `saves/` of the next folder of the list that works | Kept until the person deletes it |
  | Password change start backup (**Back up first**) | `saves/` of the data folder | `saves/` of the folder in use, only when the data folder has no room; with no room, a failed zip, or the Backups window's Stop the change goes on without it | Kept as a pinned backup until the person deletes it. A stop during the zip removes the partial file |
  | Rebuild copy | `saves/` of the data folder | `saves/` of the folder in use, only when the data folder has no room | Kept as a pinned backup until the person deletes it |

  Close now and Stop write no zip. With no folder of the list working, no backup is made and the toast says why the first one did not work.
- **The folder in use** is the first of the vault's backup folders that can take the zip (`folder_in_use`), asked again at each backup, so a drive that was away takes the next backup once it is back. `persistence.json` keeps per device which choice stood in for the first one (`stand_ins`, with no path), so a close, Back up now, or a password change's zip says where the backup went (`switched`, §3.5.1) only when that is another folder than the last time.
- **Folder check:** each folder of the list is checked on the folder lane within `FOLDER_SWITCH_CHECK_LIMIT` (30 s), a limit on the check only, one thread per stuck folder shared by every caller (`folder_probe.rs`). Missing, answering without the folder Upriv made there (`upriv_folder_gone`, §3.5.1), not answering, no permission, no room for the next zip, a zip too large for the file system, and a file system that cannot hold the name of the vault's folder (`names_unsupported`: some hold no letters beyond their own set) are the folder's failures; a vault read error or a stop ends the walk. Only Upriv's own subfolders are created: an unplugged drive never becomes a new folder on the local disk. A backup row never sits inside an `upriv-unlocked` folder of this device's unlocked folder rows, nor the other way round (`folder_overlap`).
- **Writing:** a zip counts once it is read back in full, renamed without replacing anything (the next stamp on `AlreadyExists`), and its name flushed with every folder that leads to it (§2.4, Renames); a zip whose name could not be flushed stays with its record, answers the error, and rotates nothing. A flush the file system does not support (`ENOSYS`, `EINVAL`, `ENOTSUP`) counts as done. Cleanup comes after that point, and a failed delete is only logged and retried by the next backup. A `.zip.partial` with a record is removed when Upriv next reaches its folder. One cut off before its record is an empty file, and goes with Delete vault.
- **References:** every zip gets a reference to its folder in `persistence.json` (`backup_folders`: `ref`, `device`, `system`, `path`, and `id`, the ID of the folder Upriv made there; `data` names the data folder), and a backup key names its folder by reference: `<ref>/rotating/<file>` or `<ref>/saves/<file>`. References go once their zips are gone: deleted by the person, or missing from a folder whose vault folder is there. A folder this device recorded whose path is gone, or holds another folder's ID, is looked for by its ID on the other drives (§3.5.1), and its record follows it.
- **Retention:** while `[backup] retention` is `keep_all`, a close's zip goes to `saves/`, like Back up now's, so a Keep last chosen later rotates only the zips written after it. `backups_written` in `persistence.json` lists the zips Upriv wrote, in write order, each with its folder's reference, and is saved before each zip is written. Retention, listed-partial cleanup, and the delete switch touch only those names, and rotation only in `rotating/` of the folder in use, so a person's files, zips from a restored copy, and zips in a folder no longer in use are safe. A reference counts as the folder in use when its `path` is that folder on this device, with the same ID where both are known, and the zip is there, whichever device wrote it. A name that is gone from a reachable folder leaves the list. In Count mode, each recorded file within `keep_last` other than the close's new zip is checked with `backup_written` (`KeepAll` opens none): real backups count; a file that reads and holds no backup (see File name below) stays as it is, does not count, and drops its record (`backups_rotation_not_backup`); a file whose read fails (an I/O error, permission error, or zip CRC error) keeps its record and does not count toward `keep_last`, so a real backup is never deleted on the strength of a non-backup or unreadable file. Beyond `keep_last`, rotation weighs each zip once through `lost_since`: a file that reads and holds no backup stays and drops its record (`backups_rotation_not_backup`), and one whose read fails keeps its record and is not rotated. If the newest backup cannot be read or a missing blob cannot be checked against its positions list, the older backup and its record stay until a later rotation can complete the comparison. Rotation removes each remaining old zip through the delete of backups' steps (§2.10), in the vault's Overwriting mode: recorded in `backups_deleting` and set aside as `<name>.deleting` before it is erased, so a zip it cuts short is never listed as a backup.
- **Data lost outside Upriv:** before rotation removes an old zip, it weighs that zip against the one this close wrote, with no key (`vault/lost_data.rs`), from each zip's central directory. It finds: a blob whose bytes differ and that the new zip is known to hold damaged while the old one is not (`damaged` in each zip's record: the parts the disk did not read while the zip was written, the blobs the vault marked as missing or damaged at that close, and those in `changed_blobs`), however recent its last change; a blob whose length or CRC-32 differs though its last change on the disk is a day or more before the time the old zip's `upriv-backup.json` holds (a flipped bit, a sync tool's version, an older copy put back; a day covers a drive moved between clocks and time zones); or a blob the new zip's positions list names that the new zip does not hold (gone from `data/`). When it finds one, the old zip moves into `saves/` through the same pin machinery as `pin_backup` (a taken name in `saves/` takes the next free stamp, or `_2` when named, and nothing is removed), where rotation never reaches it, the changed blobs join `changed_blobs` for the pass after the next open (§2 open, step 11), the log says `backup_kept_lost_data` (`changed`, `gone`), and the close answers `backupKept`, which the list toasts even during Close all. Each comparison opens both backups once and reads their metadata and blob checksums. Only when a blob is absent from the new ZIP does the comparison read the index and positions list from that same open ZIP.
- **Which zips hold the vault as it is:** a record in `backups_written` names the files its zip holds (`index_hash`). A zip takes the `index_hash` recorded with the store it copies, so a close's zip, Back up now's, and Back up first's all carry it, and a move or a rename keeps it. It takes none when the store on the disk is not the one `content_hash` names (a session a crash cut off, a change outside Upriv), and neither does a zip an import brought in. With `keep_current`, a close of unchanged files writes no zip while one of those records in the folder in use names its files, holds none of them damaged that the vault holds whole (`damaged`), and that zip is there, in `rotating/` or `saves/`, by its name and its `written_at` (or that folder cannot be reached to tell). So deleting one backup writes no other while another holds the same files, and after a switch the next close writes a zip unless the new folder holds one. A password change, an Unlock effort change, or a rebuild clears `index_hash` on every zip's record, since none holds the store as it is; a stopped password change renames it instead, for its fresh write key.
- **Devices:** `persistence.json` holds one `BackupDeviceRecord` per device ID under `last_backups` (`index_hash`: the files of its last backup, a close's or Back up now's; `backed_up`; `rewritten`, set on every record by those three), so skip-unchanged holds per device when a data folder moves between computers. Files count as unchanged when they are those of that record, or of the newest zip in the folder in use, another device's too. Files that are back to what an older zip holds count as changed, since the newest one holds others. A user open on a device with no record makes one from the tree it found (`index_hash` alone), so a new vault, an import, a copy of a backup, or a vault from another device compares from its first open there. A close that zips unchanged files answers why (`backupReason`: `rewritten`, `moved`, `missing`, `incomplete`, `first`) with the folder it wrote to (`backupFolder`), and the list toasts it, except during Close all; changed files need no reason.
- **Listing** (`vault/backup/folders.rs`, `listing.rs`): `backup_folders` names the folders with no look at any drive: the one this device used last, the default folder, the others the vault's record names, then the rest of this device's lists, each once. `backup_folder_list` then answers for one of them, checked with its own limit (`FOLDER_STATUS_CHECK_LIMIT`), so one stuck drive never hides or delays another, and `backup_folder_in_use` walks the lists for the folder the next backup goes to. Each folder lists the backups (see File name) whose cleartext `store/header/vault.header` carries this vault's content identity, or none that reads (a delete overwrote it, or it is damaged), so the data folder's `upriv-backups/<id>/` shows what a Delete vault would take. The identity comes from a header file that parses, else from the key copy at the start of a blob of `store/data/`; only a vault with neither lists every backup there. A folder no longer in use is dimmed, with a line saying Upriv no longer writes or deletes there; what is reachable can still be deleted, named, pinned, or exported. A folder that cannot be reached shows its status, Retry, and, while the vault's record names it, Forget (`backup_folder_forget`, the files stay). A phone shows the same sections; its folders show their tree's name, and the open button opens the tree in the Files app.
- **File name.** A zip is `<stamp>-<id>.zip`, in `rotating/` or `saves/`, or `<name>.zip` in `saves/` once named, and holds one folder, `<id>/` (the vault's id when it was written), with `README.md`, `vault_settings.toml`, and `store/` in it, and beside that folder `.upriv-meta/upriv-backup.json`. That `vault_settings.toml`, like every copy's (`snapshot_settings_bytes`: a store zip and `.upriv-meta/` too), holds the vault's settings without its folder lists, which belong to each device and data folder, its `[deleting]` and `[importing]` marks, or `password_changed_at`, so a vault made from it starts on the lists the wizard shows. `upriv-backup.json` is `{"format_version":1,"written_at":"<time>"}`, the UTC time the zip was written (RFC 3339 with milliseconds), the same instant its `README.md` records and the stamp of its file name. It is the zip's first file, after the folder entries. A backup is known by what it holds, never by its file name (`zip_io::backup_written`): a regular `.zip` file in a backup folder whose store sits in one folder and whose `upriv-backup.json` beside it reads (at most 4 KiB, a `written_at` that names a real instant). A `-upriv.zip` export copied into the folder carries none, so it is no backup; a backup renamed outside Upriv stays one. On every system the id in the file name is cut at its end (never ending in `-`), or left out (`<stamp>.zip`), so that the zip's path in the longer of its folder's `rotating/` and `saves/`, with `.deleting` after it, stays within 259 UTF-16 units and its name within 255 bytes: a zip may move into `saves/` (a pin, a name, a lost-data keep) and is set aside as `<name>.deleting` for its delete. The folder inside keeps the whole id, and an unnamed backup's export takes the id from that folder.
- **Naming and pinning** (`backup_rename`, `backup_pin`): a backup's name is its file name, `<name>.zip` in `saves/` of its folder. Up to 80 characters and the room the folder leaves; characters a system refuses become `_`, and a Windows device name takes `_` (`CON_.zip`). A name in the form a backup is written with is refused (`backup_name_invalid`): it would read back as none. A name taken in `saves/` (an entry there ignoring case, a zip set aside there as `<name>.zip.deleting`, or, ignoring case, a name a record of the vault in that folder holds: a zip it wrote, a delete not finished) takes the next free number, `<name>_2.zip`, the end of the name cut to fit. An empty name gives the zip back that form, at the first free stamp from the time its `upriv-backup.json` holds. A name that differs from a saved zip's own only in case goes in two renames, through that form, so a system that folds case renames it too. Pinning a rotating backup (`backup_pin`, and lost-data keeps) uses the same `RenameMoves` machinery: a taken name in `saves/` takes `<name>_2.zip` for a named zip or the next free stamp for an unnamed zip, and nothing is ever replaced or removed. Only the file name changes, never what the zip holds. Each entry carries the room a name has there (`nameRoom`: `{ units, bytes }`, UTF-16 units and UTF-8 bytes for `<name>.zip`, measured in the longer of its folder's `rotating/` and `saves/`; the bytes are at most 221, so the file its export writes, `<name>-backup_99.zip.<random>.upriv-part`, has a name every system takes), and the name field keeps only what fits it and 80 characters (`fitBackupName`: of what is typed or pasted, as much as fits stays), with the limit in its hint, or a line saying the folder's path leaves no room for a name. Core shortens a name (trim, joined spaces, `_`) and lengthens only a device name, by its `_`; it refuses a name that does not fit (`backup_name_too_long`), while a close's or Back up now's zip is always written. Both naming and pinning run under the vault's directory lock, refuse while that backup is being exported, and never replace or remove a file. The zip's record in `backups_written` follows each rename; if one is cut short, that zip only stops being deleted automatically, and a later close may write one more. The name is readable without the password, like the vault's name, and an exported copy keeps it.
- Row: **name** (the person's, else the file name), **date** (the time its `upriv-backup.json` holds), and size.
- Its actions: **`modal.backup.pin`** on a rotating one, then one ⋯ menu with **`action.create_vault_from_backup`** (the create-vault wizard with the backup's path filled in), **`modal.backup.rename`**, **`modal.backup.move`**, **`modal.backup.export`**, **`action.open_folder`**, and **`action.delete`** (confirm with `<vault id>_<count>`) (§8.2.3).
- **Export** (`backup_export`, § RPC surface): the row's export, or Export copy of selected in the selection bar, opens the folder step in place. One backup grows its own row; several show in the window's footer, above the selection bar, and stay put while the list scrolls. The field's button opens the picker, and a picked, kept, or typed folder waits for the step's own Export (Enter on desktop), so the person sees where the file goes (`useBackupPanel`). The same place then shows the persistent progress bar (`useJobProgress`), the elapsed time, and Stop copy. `useBackupExportJob` is owned by the vault list: the export survives closing the window, which shows it again when it reopens, and the toast names the saved file. One backup export runs at a time; a second press answers `toast.backup_export_busy`. While it runs, the backups it reads cannot be moved, deleted, or pinned.
- **Move** (`backup_move`, § RPC surface): the row's move, or Move of what is selected in the selection bar, asks for the folder in the same places (`useBackupPanel`), then shows the bar, the elapsed time, and Stop there. `useBackupMoveJob` is owned by the vault list, as the export is: the move survives closing the window, one runs at a time (`toast.backup_move_busy`), and the toast says how many backups moved. A phone's window shows the list's toast, which it covers. The vault opens and closes meanwhile. Nothing else touches the backups on the move, and the vault's delete and rename wait (`backupCopyVaultIds`).
- **No in-place restore** — backups are snapshots for export or seeding a **new** vault import; the source vault is unchanged.

Related: PRD **RF-56**, **RF-UI-05**.

### 2.10 Secure deletion (`secure_wipe`)

**Originals the person chooses (RF-44c).** The vault list owns `external_overwrite` on the import lane. A request with `job` and `paths` returns a digest binding the ordered tree, file sizes, modification times, SHA-256 content fingerprints, and the items that stay with their reasons. It leaves file identities out, since Linux numbers the files of a FAT or exFAT drive anew. With explicit consent the request carries that digest. Core rechecks the entire selection before writing (`overwrite_changed` when it differs, with nothing written) and verifies each opened file again before its turn, by its identity too. It writes one random pass over the parts of the file that take room on the drive (writing the holes of a sparse file too would fill it), syncs it and compares the digest of the accepted bytes with a readback, which the system may answer from its memory. Windows includes named data streams in measurement, confirmation and verification, and requests deletion through the held base handle. Verification covers logical file bytes only.

Any file can go. An item stays only for a reason core names (`failures[].reason`), and the rest of the selection goes:

| Reason | What stays |
|--------|------------|
| `permission`, `read_only`, `in_use`, `missing`, `changed`, `no_space`, `unreadable` | What the system refuses, or what the drive has no room for or could not read or write. On Unix the folder that holds an item must take changes too, checked before the first write, so no file loses its content and keeps its name. |
| `in_use_by_upriv` | What Upriv works on now: the active `.upriv` (Delete data folder erases it), the unlocked folders of open vaults, and a backup zip a copy reads. Also every other `.upriv` while a data folder is copied or deleted, and one whose vault another Upriv has open. |
| `home` | The whole home folder, or a folder or drive that holds it. Everything inside can be chosen. |
| `special` | A device. |
| `other_drive` | Another drive mounted inside a chosen folder, or a folder shown there a second time (a bind mount). Chosen on its own, its files go and its top folder stays. |

A folder that keeps something stays with it and is not named again. A link, a socket, or a pipe has no content of its own: only its name goes, and a link's target stays (`names`). A file with several names loses its content in all of them, and `linked` counts the ones with a name outside the selection. A file its owner marked read-only goes: the preview reads it as it is, and the pass lifts the mark. An item chosen twice, or inside a chosen folder, counts once. One with the identity of an item met before, on a drive that tells its files apart badly, is `changed` when it is still there at the end. `upriv` names each place that holds vaults or backups of Upriv, for the vault loss warning.

Electron’s isolated preload authorizes native picks and trusted OS drops. Removing an item revokes its authorization. Core reserves the data folder job slot while the selection holds a `.upriv`, so no switch enters one before the pass ends. Links before an item's own name are resolved once, and a link that appears there later ends that item as `changed`. Unix desktops make a temporary owner-only sibling directory before the first write, move the verified name into it, check the moved object and remove it there. On a drive that keeps no permissions (FAT, exFAT) that directory reads as its parent does. A mismatch triggers restoration without replacing a new arrival. A crash can leave `.upriv-erase-<uuid>/` beside the original, empty or holding it as `item`. Keep the selected tree idle throughout the operation.

Android uses temporary grants from the platform external-storage provider, and its picker opens on the phone's storage. A pick it gives no access to, and the whole of that storage, are named and not added, and the other picks go in (`overwrite.not_added`); the top of a USB drive is a drive chosen on its own. Android 9 names the phone's Documents as a storage of its own (`home:`), which core reads as the same place. The selection bridge enumerates direct children and passes descriptors to Rust. For regular files it renames the verified document to a random sibling, checks the identity again and requests deletion of that document. Where the renamed document is out of reach, it deletes the checked one directly: on Android 9, whose provider answers no renamed document, and, for a file picked on its own, on Android 12 to 15, whose provider revokes its grant during the rename. Provider operations are separate calls. Folders on all platforms are processed after their children and require empty-only removal. Android checks the moved directory through a held descriptor, allowing the storage provider to project its own directory modes. When Android denies direct folder access, the folder remains and appears in the report.

Stop preserves remaining names and can leave a partially overwritten file. The report identifies failures by selected root index, relative path and kind, including a retained name if restoration fails. Details stay in the window. Only counts appear in notifications. No import cache, persistent history or path logging.

> **`encrypted` + virtual mount:** wipe on the unlocked folder normally **not applicable** (no plaintext on disk).  
> **`plain_text`:** wipe the plaintext unlocked folder on close (and before delete).

**Problem:** on HDD, `remove_file` / `rm -rf` **do not** erase bytes — only mark clusters free. On SSD, per-file wipe is best effort.

**Requirement:** before removing a plaintext `plain_text` folder, overwrite + `fsync` + `unlink`. Close now alone removes with `unlink`, because the person chose speed behind that warning (RF-42b).

**The Overwriting setting** (`[security] overwrite`, `DeleteMode`: `keys`, the default; `none`; `all`; absent or unknown reads `keys`; `anytime` in `edit-policy.json`) says how an open vault lets go of data, and the delete of backups and rotation follow it. A chunk opens only with its key and its nonce, which exists only at the chunk's start, so a blob is unreadable once its key copy, every chunk's nonce, and every record are overwritten, even to someone who holds the key (SECURITY-CRYPTO, Released blobs, edits, and the close).

| What lets go | `none` | `keys` | `all` |
|---|---|---|---|
| A released blob (a delete in the file manager or the unlocked folder, a rename over a file, a whole rewrite, a pack's old blob), after the seal that flushed | Removed | Stripped by its sealed layout (key copy, each live chunk's nonce block, every byte no live chunk covers), made durable, removed | Stripped, made durable, moved to `erasing/`; the next normal close overwrites every byte |
| Unclaimed data's Delete for good (`delete_unclaimed`) | Removed | Stripped by its newest record and its grid, moved to `erasing/` | Same as `keys` |
| Dead spans an edit left (the sealed rewritten list) | Not tracked: the close empties the list, but for a blob whose record it could not write | Overwritten in place by each normal close, once the blob ends with a record of its file as it is | Same as `keys` |
| The previous header and index copy a save replaces | Left | First 4096 bytes of an index copy, a header copy whole, once the new name is on disk | Same as `keys` |
| An old backup rotation removes, a backup the Backups window deletes | Removed | What opens it, by its own positions list | That, made durable, then every byte |

A Stop of the file manager's delete moves what is not stripped yet into `erasing/`; a close told to hurry removes it with no overwrite. Each normal close and each closed-vault job erases `erasing/` (every item's first 4096 bytes, made durable, then every other byte) with no key in RAM; Close now removes it. **Positions list** (`store/positions.json`): run starts of each blob, or `old`, with the hash of the index beside it; no length, size, count, name, or path. The create writes it, every close and closed-vault job writes it, and every open removes it; one an open cannot remove counts as none: the open notes every file rewritten, and it seals at once, so the list stops matching (`positions_kept`). A delete with no password (Delete vault, a backup's delete, rotation) uses it while its `index` matches; otherwise the whole overwrite. **Hide file sizes** (`[security] hide_sizes`, default `true`, from the next open): Padmé lengths for blobs, records, and the index file; the pass after an open converts existing blobs.

**Delete vault** (`vault_delete`, a job on the delete lane) and **Delete backups** (`backup_delete`, the same lane) run on one delete engine (`vault/erase.rs`). Every overwrite it makes is one pass of random bytes. Delete vault takes the mode the person chose in its window, which starts on the Overwriting setting; Delete backups takes the setting from `vault_settings.toml` when it starts:
- `keys`: overwrites what lets a password, or a copy of the key, open the files: by the positions list, each `data/` blob's key copy, the block at the start of every slot, and every record (`Reach::Pieces`); `unclaimed/` and `erasing/` whole; the header, index, positions, and `persistence.json` files whole; the `vault_settings.toml` the delete replaced when it began, whole; and inside each backup zip the same by that zip's own list, with its header, index, positions, and `vault_settings.toml` entries whole (`Reach::ZipPieces`, `store_zip_ranges`). A blob the list cannot place, a file of another name in `data/` or `unclaimed/`, and a zip whose central directory does not read are overwritten whole.
- `none`: removes the files with no overwrite.
- `all`: overwrites `keys`'s ranges in every file first, made durable, then every remaining byte; names go in the second pass, and Continue starts again from the first. `persistence.json`, which opens nothing, is overwritten only in the second pass, after the zips outside the data folder, whose places it alone records.

**Delete data folder** uses the same engine across `.upriv`. Core checks live sessions and acquires runtime locks before marking the folder. A vault held elsewhere stops the job before any mount is detached or runtime state is changed. Only after every lock is held and the mark is durable may core detach stale mounts. Damage and newer formats inside the chosen folder do not block it. Both overwrite modes cover a newer vault in full. In `keys`, metadata outside stores and backup archives gets a full overwrite. In `all` the first pass reaches every vault before the second pass starts. A link at `.upriv` selects its contents and the link itself, leaving its target directory. Links inside the tree lose only their names.

Reachable verified plain-text leftovers are wiped regardless of mode. Continue repeats the search for orphan markers and reachable records from other devices, covering a crash between the mark and the wipe. The result counts retained copies in `plainKept`. Outside backups stay unless selected or covered by an unfinished delete. Skipped outside folders set `outsideKept`. A failed local file stays marked for Continue while erasure proceeds through the rest. The `data_folder_deleted` event records mode, hurry flag, vault count, active status and outside-backup choice without paths or names.

Delete vault and Delete data folder check each directory down to `rotating/` and `saves/` of `upriv-backups/<id>/` for links before erasing backups. A pending `.zip.partial` belongs to its recorded file and parent when those identities are recoverable. Without that proof, a leftover must match the exact timestamped name the writer generates for the vault, with no completed reservation for that name. A readable backup of another vault stays. A named or timestamped `.zip.deleting` is checked as a backup. One that no longer reads, since an interrupted overwrite damaged it, goes when the deletion record of that name and location says so, and on every Continue. In a mode that overwrites, both deletes rename each zip they erase `<name>.deleting` once the mark is on the disk and before the first overwrite, in the data folder and outside (`set_zips_aside`); a zip that cannot take that name (taken, or too long) goes under its own. Other files sharing a suffix stay.

Overwrites are flushed in batches of files on one device before their names go, and each folder is flushed once its names are gone. Delete vault reads the vault's content identity before anything is erased (from a header file that parses, else from the key copy at the start of a blob of `store/data/`), then records `[deleting]` (with the mode, `overwrite`, the outside-backups choice, `outside_backups`, and that identity, `identity`) in `vault_settings.toml` first and removes `vault_settings.toml` last (after `persistence.json`), so a crash at any step leaves a `deleting` row with **Continue**, which goes on from what is left in the recorded mode. In a mode that overwrites, the record writes `vault_settings.toml` down to what lists the row, the storage copy, and the mark, and overwrites the file it replaced (the folder lists and settings) as a header copy is; the last step removes only its name, so a removal that fails still leaves a file that reads, with **Continue**. It always deletes this vault's backups in the data folder's `upriv-backups/<id>/` (the zips whose store carries the recorded identity, or none left to read; other files there stay) and every zip whose delete did not finish, and the zips it wrote outside the data folder when its switch is on (a recorded file outside that reads and holds no backup stays, logged `vault_delete_outside_not_backup`, while one whose read fails stays a delete target so Upriv wipes what it recorded). A backup delete records each zip in `persistence.json` (`backups_deleting`) and renames it `<name>.deleting` before it erases it, so its Continue, in the Backups window, finishes each in its recorded mode. **Delete now** (`job_hurry` on the running delete, offered while its mode overwrites, or `now` on a delete the app did not finish) removes what is not overwritten yet with no overwrite. Rotation records and sets aside every zip it rotates before erasing any, and the next close's rotation finishes what a stop, a hurry, or a crash left (`backups_rotated`). An empty vault folder left by a crash at the last step is free for a create of that id. The logs are `vault_deleted` (`id`, `mode`, `now`), `backups_deleted` (`id`, `count`, `continued`, `modes`: the zips of each mode, such as `keys:2,all:1`, `now`, `kept`), `backups_rotated` (`id`, `count`, `modes`), and `vault_delete_outside_kept`.

**Algorithm (per file, order: deepest files first):**

```text
for each regular file in the plaintext unlocked folder (do not follow symlinks outside):
  1. open O_RDWR
  2. write random bytes from offset 0 to file_size, once
  3. hold it in its folder's batch (up to 256 files or 64 MiB)
when the batch is full, before entering a subfolder, and when the folder ends:
  4. make the batch durable with one flush of the drive's cache:
       Linux: sync_file_range each file (its bytes written and waited for,
       nothing else the file system holds), then fdatasync of one file
       (FAT and exFAT empty the drive's cache only on an fsync)
       Android: syncfs, then fdatasync of one file
       macOS: fsync each file, then one F_FULLFSYNC
       Windows and other systems: fsync each file, as it is overwritten
  5. close and remove_file each one; a failed flush keeps the whole batch
delete empty directories bottom-up
optional: fsync on the folder's parent directory
```

**Suggested implementation (`upriv-core`):**

```rust
fn secure_wipe_path(path: &Path) -> Result<()> {
    if path.is_symlink() { return Err(SymlinkNotAllowed); }
    if path.is_file() {
        wipe_file_contents(path)?;
        std::fs::remove_file(path)?;
        return Ok(());
    }
    if path.is_dir() {
        for entry in WalkDir::new(path).contents_first(true) {
            secure_wipe_path(entry.path())?;
        }
        std::fs::remove_dir(path)?;
    }
    Ok(())
}
```

Pure Rust on every OS (`vault/wipe.rs`); no `shred` process.

**Settings (`vaults/<id>/vault_settings.toml` → `[security]`):**

```toml
[security]
overwrite = "keys"             # "keys" | "none" | "all"
hide_sizes = true
```

| Field | Default | Notes |
|-------|---------|-------|
| `overwrite` | `keys` | The Overwriting setting; absent or unknown reads `keys`. Applies from the next delete, edit, or close |
| `hide_sizes` | `true` | Hide file sizes; absent reads `true`. Applies from the next open |

**When to run the same wipe**

| Flow | Wipe? |
|------|-------|
| Successful `close()` of `plain_text` | **Yes** — overwrite the folder, then remove it |
| Delete the folder (recovery D, `vault_plain_leftover_remove`) | **Yes** |
| Auto-close | Same as `close()` |
| Close now, on one vault, on a running close, or from the quit dialog | **No** — the files are removed with no overwrite (RF-42b) |
| Close fails before the folder is read back into `store/` | **No** — folder intact, session stays open |
| Interruption during wipe | The folder may be partial; its record keeps it tracked, and recovery runs on the next open |
| A released blob, Delete for good, the dead spans, the previous header and index copies, rotation, `keys` / `all` | **Yes** — what opens them, and in `all` then every byte of what was let go (§2.10 table) |
| The same, `none` | **No** — removed as they are |
| Close now with items in `erasing/` | **No** — removed with no overwrite |
| Delete vault or delete backups, `keys` / `all` | **Yes** — the key ranges, or every byte, then the files are removed |
| Delete vault or delete backups, `none` | **No** — the files are removed as they are |
| Delete now on a running delete | **No** — what is not overwritten yet is removed as it is |
| Delete vault with a leftover plain-text folder | **Yes** — every byte of that folder, whatever the mode |

**Limits (document to user)**

| Media | Guarantee |
|-------|-----------|
| **Mechanical HDD** | Well-done wipe ≈ **unrecoverable** for common tools |
| **SSD / flash** | **No guarantee** — wear leveling / TRIM; wipe = best effort |
| Unallocated volume space | Out of scope — does not wipe entire disk |
| External copies | Not affected |

**Do not:** `rm -rf` a plaintext unlocked folder without overwriting it first, on any path but Close now.

Related: PRD **RF-41–RF-44**; tests §13.2 (`secure_wipe` mock verifies overwrite before unlink).

---

## 3. File layout and settings

### 3.1 `.upriv/app_settings.toml` (marker + app settings)

Single file at `.upriv/app_settings.toml`: format version, UI, passwords, logging, app, the app's unlocked folder and backup folder lists (§3.5), and the device registry. The layout under `.upriv/` is fixed in code (§3.4).

```toml
# Upriv settings of this data folder.
# Written by Upriv. Edit only while Upriv is closed. At startup, on data
# folder selection or on save, Upriv removes unknown keys and broken lines.
# A broken section title removes its whole section. If nothing can be read,
# Upriv renames the file with .corrupt and starts over.
format_version = 1

[ui]
locale = "en"
theme = "dark"
# time_format = "24h"                        # optional; "24h" or "12h" (AM and PM)
# date_order = "day"                         # optional; "day", "month", or "year" first
file_manager_dock_expanded = false
# always_show_hidden_vaults = false          # optional; Hidden vaults section
# vault_list_allow_drag_into_group = true    # optional
# vault_list_show_drag = true                # optional
# vault_list_sort = "order"                  # optional; see table below
# vault_list_sort_direction = "asc"          # optional
# vault_list_view = "default"                # optional
# vault_list_search = ""                     # optional
# vault_list_keep_search = true              # optional
# vault_list_show_create_button = true       # optional
# vault_list_show_header_more_button = true  # optional; the header's ⋮ menu
# lifecycle_open_file_manager_on_open = false # optional; open file manager after unlock if no other modal
# lifecycle_confirm_close_now = true          # optional; ask before Close now
# lifecycle_confirm_quit_now = true           # optional
# lifecycle_confirm_stop = true               # optional; Stop takes a second press everywhere
# lifecycle_confirm_lock = false              # optional; a row's Lock takes a second click
last_opened_vault = "my-encrypted-notes"

[passwords]
clipboard_clear_seconds = 120     # 10..=600; always enabled for copied password fields
generated_vault_length = 18       # 12..=128; default generated length for vaults
generated_seven_zip_length = 20   # 12..=128; default generated length for .7z exports

[logging]
enabled = true
level = "info"
entries_per_file = 1000
keep_last_entries = 10000

# Unlocked folders: where an open vault's files appear to other apps, one list per device.
# `when_encrypted` is one switch for every device: encrypted vaults get a folder too.
[unlocked_folders]
when_encrypted = false

[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1]                   # first to last: row numbers, and "beside_data_folder" where the person put it
next_number = 2

[[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = ""
path = "/mnt/ssd"

# Backups: folders for new backups, one list per device.
# A device with no list uses upriv-backups/ beside .upriv.
[backup_folders.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1, "default"]   # first to last: every row, and "default"
next_number = 2

[[backup_folders.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = "Backup disk"
path = "/media/~/Backup"
id = "8c1f0f0f6c0b4e8f9a7d3b5e2a1c4d60"   # the folder Upriv made there; Upriv writes it

[devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
number = 1
name = "Notebook"
```

A device group is made the first time it holds something and stays until Remove device takes it. It always writes its whole order.

The file carries its warning and the comment above each folder list; the notes beside the values are this document's. A section with a comment is written on its own, right after it (`SettingsBody`), so no text a value holds, such as a saved search, can take a comment meant for a section.

**Upriv marker:** a folder is `<data folder>` when it holds a folder named `.upriv` (or a link to one), whatever that folder holds. An `app_settings.toml` there keeps the settings left after dropping broken lines or sections (§3.2.4). If nothing reads, the file is quarantined. The Gate's resolve (`data_folder_resolve`) and an apply write defaults for missing, empty or quarantined settings, with a file notice. Other lookups never recreate settings. An entry named `.upriv` that is not a folder (a file, a special file, a link that does not lead to a folder) makes no data folder, and Upriv never renames, writes, or deletes it: every read counts it as no data folder, its row reads `unrecognized`, and no data folder is made beside it (`data_folder_unrecognized`).

**Data folder location:** not in `app_settings.toml`. The data folder list is `.upriv-data-folders.toml` in the app home (§3.5.3), because a data folder cannot name itself.

#### `[ui]` — fields and where they are saved (v1 desktop)

**On disk:** **flat keys under `[ui]`**. General UI (`locale`, `theme`, `time_format`, `date_order`, `file_manager_dock_expanded`, `always_show_hidden_vaults`) then the `vault_list_*` keys of the list, the header ⋮ among them (`vault_list_show_header_more_button`).

**Wire / RPC:** flat `settings.ui.*` below (what TypeScript and the daemon exchange).

| Wire key | TOML (on disk) | Edited in App settings modal? | When persisted |
|-----|----------------|----------------------------------|----------------|
| `locale` | `[ui].locale` | Yes (Language) | Explicit **Save** in App settings |
| `theme` | `[ui].theme` | Yes (Themes) | Explicit **Save** in App settings |
| `date_order` | `[ui].date_order` | Yes (General) | Explicit **Save** in App settings. `day` (default), `month`, or `year`: what a date on screen starts with (§8.2.1, Dates). Any other value reads as the default. |
| `time_format` | `[ui].time_format` | Yes (General) | Explicit **Save** in App settings. `24h` (default), or `12h` with AM and PM. Any other value reads as the default. |
| `vault_list_show_header_more_button` | `[ui].vault_list_show_header_more_button` | Yes (General) | Explicit **Save** in App settings. Default `true`. Shows the header overflow (⋮) menu. |
| `lifecycle_open_file_manager_on_open` | `[ui].lifecycle_open_file_manager_on_open` | Yes (General) | Explicit **Save** in App settings. Default `false`. When `true`, after unlock succeeds open the in-app file manager if no other modal is open. |
| `lifecycle_confirm_close_now` | `[ui].lifecycle_confirm_close_now` | Yes (General) | Explicit **Save** in App settings, or at once from Don't ask again in the Close now window. Default `true`. Unsaved editor changes always ask. |
| `lifecycle_confirm_quit_now` | `[ui].lifecycle_confirm_quit_now` | Yes | Defaults to true. Only desktop uses this confirmation. Don't ask again starts unchecked and changes this setting alone. |
| `lifecycle_confirm_stop` | `[ui].lifecycle_confirm_stop` | Yes (General) | Explicit **Save** in App settings. Default `true`. Stop everywhere, including dialogs, and Cancel for queued deletions on vault rows require a second press within 4 s. When disabled, one press suffices. |
| `lifecycle_confirm_lock` | `[ui].lifecycle_confirm_lock` | Yes (General) | Explicit **Save** in App settings. Default `false`. When `true`, a vault row's Lock takes the same second click. Unlock never does: it only opens its password window. |
| `file_manager_dock_expanded` | `[ui].file_manager_dock_expanded` | **No** | When user **expands or collapses** the minimized file-manager dock (bottom-right chip list). Restored on next app launch. Default `false` (collapsed — count button only). |
| `always_show_hidden_vaults` | `[ui].always_show_hidden_vaults` | Yes (Hidden vaults) | Explicit **Save** in App settings |
| `vault_list_show_drag` | `[ui].vault_list_show_drag` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows vertical drag grips on the vault list; off hides grips only (order/sort unchanged). |
| `vault_list_show_create_button` | `[ui].vault_list_show_create_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the new-vault (+) button. |
| `vault_list_show_search_button` | `[ui].vault_list_show_search_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the search button. A saved `vault_list_search` still filters when hidden. |
| `vault_list_show_sort_button` | `[ui].vault_list_show_sort_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the sort button. Current sort stays in effect when hidden. |
| `vault_list_show_view_button` | `[ui].vault_list_show_view_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the view button. Current view stays in effect when hidden. |
| `vault_list_show_vault_more_button` | `[ui].vault_list_show_vault_more_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the vault row overflow (⋯) menu. |
| `vault_list_show_vault_settings_button` | `[ui].vault_list_show_vault_settings_button` | Yes (Vault list) | Explicit **Save** in App settings. Default `true`. Shows the vault row settings (gear) menu. |
| `vault_list_show_group_settings_button` | `[ui].vault_list_show_group_settings_button` | Yes (Groups) | Explicit **Save** in App settings. Default `true`. Shows the group header settings gear. |
| `vault_list_allow_drag_into_group` | `[ui].vault_list_allow_drag_into_group` | Yes (Groups) | Explicit **Save** in App settings. Default `true`. Drop vault onto group to assign / onto list to ungroup. |
| `vault_list_sort`, `vault_list_sort_direction` | `[ui].vault_list_sort*` | No | When user changes sort on the vault list toolbar |
| `vault_list_view` | `[ui].vault_list_view` | No | When user toggles list view on the vault list toolbar |
| `vault_list_keep_search` | `[ui].vault_list_keep_search` | Yes | Defaults to true. Off clears the stored search while retaining the current query in RAM for this data folder. |
| `vault_list_search` | `[ui].vault_list_search` | No | Write after 400 ms of inactivity only with persistence enabled. Otherwise core reads and writes an empty value. The control is open while it has focus or holds text; with text, its icon is a clear button that empties it, closes it, and drops focus. On a phone the list icon and title give their room to the controls whenever the row cannot hold them at full width beside every shown control (the search counted at its open width while open); the create button stays. Filters ungrouped vault names, group names, and vaults inside groups. |

**File manager window focus (desktop):** the window takes the focus when it opens (`FileManagerModal`), unless a window above it has it, so Escape minimizes it and leaves no focus ring on the vault's row, and Enter never presses that row behind it. Tab goes round inside it, as in every window (`cycleTabInside`).

**What another screen covers (mobile):** the vault list behind an open file manager, and behind the Gate, stays drawn but takes no touch, no screen reader, and no focus of a keyboard plugged into the phone (`CoveredScreen`, `setFocusBlocked`).

**Minimized file-manager dock:** after **Minimize** on a file-manager modal, vault chips appear in a floating dock. One control toggles between showing all chips vs. a single collapsed button with the count. That expanded/collapsed choice is written to `[ui] file_manager_dock_expanded` on each toggle — not exposed as a checkbox in App settings. The dock moves on the click and the write runs once the motion ends; a write that fails puts the dock back as saved. On a phone the chips fade and rise on the native driver; the dock floats over the screen, so nothing else moves.

#### Logs (`.upriv/logs/`)

Plain **`.log`** text. Keep Rust `logging/format.rs` and `@upriv/shared` `domain/logs/format.ts` in sync.

| State | Name | Example |
|-------|------|---------|
| Active (being written) | `current-{seq}-{created_utc}.log` | `current-000001-20260529120000.log` |
| Archived | `{seq}-{created_utc}.log` | `000001-20260529120000.log` |

- **`seq`:** file number, monotonic across the log history, six digits.
- **`created_utc`:** when that file was created (`YYYYMMDDHHmmss`, UTC).
- Only one file carries `current-`: the one being appended to.

**Rotation:** after line `entries_per_file` (at most 1000) the active file loses its `current-` prefix and the next `current-` file starts at index `0001`. After a crash the file still named `current-…` is where writing resumes.

**Line format:** `{index:04} {iso8601_utc_ms} {LEVEL} {event} key=value …` — `LEVEL` is `DEBUG`, `INFO`, `WARN`, or `ERROR`; `event` is snake_case; each line break in a value becomes a space, and a value that holds whitespace, `=`, `"`, or `\` is written in double quotes with `\"` and `\\` (logfmt), so `name="My notes"` reads as one field. The Logs window shows a line's fields as they are written. Fields never carry a password, encryption key, host folder path, or anything stored in a vault; §12 lists the vault ids and names they carry.

```text
0001 2026-05-29T12:00:00.010Z INFO  app_started        version=0.1.0-beta.1 source=data_folder_resolve device=3e301fc022fc5185e12822bc2a251f64 system=linux
```

**The device in the log.** Logger startup failures report a fixed code on stderr without the data folder path. `app_started`, and the first line the process writes into each data folder's log (`data_folder_ready`, or `data_folder_entered` after a switch), name the device that started the process: `device` (its ID, or `unknown` followed by `run=<run id>` while it has none) and `system`. Upriv reads no name of the computer or phone, and logs none (under X11 the clipboard's connection reads the host name to find its Xauthority entry, and keeps it nowhere). `app_started` is written once per process and a switch moves the log to another data folder, so a data folder that moves between machines still says which machine wrote which lines.

**`[logging]`:**

| Key | Default | Effect |
|-----|---------|--------|
| `enabled` | `true` | `false` writes no lines and creates no `current-*` file; existing files stay |
| `level` | `"info"` | Lowest level written (`error` \| `warn` \| `info` \| `debug`); unknown values read as `info` |
| `entries_per_file` | `1000` | Lines per file before rotation (1–1000) |
| `keep_last_entries` | `10000` | About this many lines kept across archived files (`0` = no limit); the active file adds up to `entries_per_file` more |

Settings Save reconfigures the live writer (`ensure_logging_session` / `install_logging_at`). The Logs window re-reads the folder each time it opens and lists every `*.log` there; the writer only appends to a canonical `current-*` file and starts a new one when the active file is gone. Download saves the chosen files as `upriv-logs.zip`: on desktop with the other downloads, on a phone where the person says on the system's save screen, which opens on Downloads (`saveLogsZip`), with a toast once it is saved. RPC: `log_list` (metadata), `log_get` (one file), `log_delete`.

### 3.2 Vaults (`vaults/<vault_id>/`)

Each vault is a self-contained folder under `.upriv/vaults/<vault_id>/`:

```text
vaults/<vault_id>/              # vault_id = the folder form of the vault's name (§3.2.1)
├── vault_settings.toml         # the vault's settings
├── persistence.json            # what the last close recorded (+ vault_id, display_name)
├── store/                      # rest — header/ + index + chunks + positions.json
├── unclaimed/                  # Unclaimed data: blobs no file names (§7.1); not in backups
└── erasing/                    # the waiting folder: blobs let go of, waiting for a full overwrite (§2.10)
```

The vault's default backup folder is `upriv-backups/<vault_id>/` beside `.upriv` (§3.4), the Default folder choice of every backup list, made with the first zip.

A plain-text vault's leftover after an unclean close is not here: it is in its unlocked folder, tracked by its record in `.upriv/state.json` (§7.1).

**Discovery:** scan `vaults/*/vault_settings.toml` on app start.

**A folder whose `vault_settings.toml` does not load** (`vault/recover_dir.rs`) comes back when that is safe: it holds a real `store/`, no create is making it, and nothing uses it. A folder renamed outside Upriv takes the id of its name (one whose name is no vault id is renamed to the folder form of it, with `-2`, `-3`, … while something holds that id), its vault takes that id as its name when the name it had makes another folder, and its group, the last-opened pointer, `persistence.json`, and its records in `state.json` follow (`vault_folder_adopted`). The reader drops broken lines or sections from `vault_settings.toml` and restores any lost `[deleting]` or `[importing]` mark visible in the original text with its defaults (`overwrite = "keys"`, outside backups off). If nothing reads, core sets the file aside as `vault_settings.toml.corrupt.<stamp>` (`file_quarantined`). A changed file or one that cannot be moved stays untouched. A missing or set-aside file gets the defaults (encrypted, unlocked folder off), keeping any marks, with a single file notice (§3.2.4). The folder stays out of the list, untouched, when its `vault_settings.toml` did not read (an I/O error proves nothing about what it holds), when a newer Upriv wrote it (`format_version` above 1), and when it is a copy: the folder of the id it was written under (its `vault_settings.toml`'s, or else its `persistence.json`'s) still holds a vault, or another vault's `persistence.json` lists one of the backups in other folders it lists, which its rotation would delete (`vault_folder_copy_left`).

**List order:** sort vaults by `[vault] order` (ascending integer; lower = higher on screen). Vaults without `order` sort after those with an explicit value; tie-break by `display_name` (case-insensitive). Used primarily for the main vault list UI — does not affect paths or sync.

**Changing order in UI:** (1) vault settings modal — edit `[vault] order`; (2) **drag-and-drop** on the list — press/hold row (or drag handle), drag up/down, drop → app rewrites `order` on affected vaults atomically.

**Naming:**

| Field | Normalized? | Example |
|-------|-------------|---------|
| `vault_id` / folder name | Yes (§3.2.1) | `my-encrypted-notes` |
| `display_name` (UI, main `.7z` stem) | No — user input | `My Encrypted Notes` |
| `upriv-unlocked/{vault_id}/` while open | No | `upriv-unlocked/my-encrypted-notes/` |
| `upriv-backups/<id>/rotating/<stamp>-<id>.zip` | Yes | Stored zip of `store/` in `<id>/` (a pinned one: `saves/` beside `rotating/`) |

#### 3.2.1 `display_name` validation and export/import

**Forbidden in `display_name`** (and therefore in export file names such as `{display_name}-upriv.zip`): `\ / : * ? " < > |`, ASCII controls, empty/whitespace-only, trailing space or `.`, reserved Windows stems (`CON`, `PRN`, …), length > 64 characters, counted once the name is composed (NFC), as it is stored. Any other character of any alphabet is allowed, and so are internal spaces. A group name has the same rules and limit. A vault's name also has a folder form, so `upriv-backups` and `upriv-unlocked`, whose folders are Upriv's own, and a name whose folder form is a Windows device name (`Cón`) are refused, in the wizard, in vault settings, and in core.

**`vault_id`: the folder form of `display_name`.** The id is the name of the vault's folder on every system, so it keeps every character it can, and one changes only where some system would hide it, refuse it, or take two of them for one. Core makes it (`paths/vault_id.rs`, `vault_id_of`), and the screen works it out only to answer while the person types (`vaultIdOf`). Both run `vault-id-cases.json`, which also holds their tables of emoji and invisible characters.

| In the name | In the id |
|-------------|-----------|
| A capital letter of any alphabet | Its lowercase |
| A letter from A to Z with an accent | The letter |
| A space, or a run of them | `-` |
| A dot at the start | `-` |
| An emoji, however many characters it is made of | One `_` |
| A character nobody sees | Nothing |
| Anything else (`写`, `ф`, `#`, `&`) | Itself, composed (NFC) |

So `Férias 2026` is `ferias-2026`, `C#` is `c#`, `写真 2026` is `写真-2026`, and `📷 Fotos` is `_-fotos`. An id is never longer than its name, and the id of an id is that id. `vault_id_is_valid` takes a text only when it is an id a name can make: the RPCs, and the reads of folders and records, refuse any other.

**One name for each folder.** Two names with the same folder form are the same name, so the second is refused on create, rename, and import, on the screen and in core. Upriv never adds a number to make one fit. Two ids are the same when their keys are (`vault_id_key`, `sameVaultId`), which also joins what Windows or a Mac takes for one folder (`straße` and `strasse`, `ガ` written in two ways), on every system, since a data folder moves between them.

**File names.** An export, a named backup, and Export data folder write each emoji of the name as `_` and leave out the characters nobody sees (`text_for_file_name`, `textForFileName`): `❤️ Amor` exports as `_ Amor-upriv.zip`. The name fields of a backup and of Export data folder show it as it is typed. The name in the settings an export carries keeps its emoji, so an import gives it back.

**Export** (save outside vault): `{display_name}-upriv.zip` (zip of encrypted `store/`), `{display_name}-plain-text.zip`, or `{display_name}-sevenzip.7z`, written into the folder chosen in that export option; characters a system refuses become `_` in the file name (`vault_folder_name`); a file already using the name is never replaced: the export takes the next free number after an underscore (`{display_name}-upriv_2.zip`), after what the file holds, so a display name that ends in a number or holds an underscore stays clear (`Notes_2-upriv_2.zip`); **do not** change source vault `display_name`. Each export holds a **package** (`vault/package.rs`): an outer folder named like the archive file (`My notes-upriv/`), holding a vault folder named after the vault's id (`my-notes/…`).

**Import** (a `.zip`, a `.7z`, or a folder → new vault): the name the settings it carries hold, as the person typed it, or else the vault's folder → proposed `display_name` (`vaultName` of `vault_import_probe`; a `.7z` with a password answers it with its password test), so renaming the file changes nothing. Documents, a plain folder, and a `store/` with no folder around it suggest none: the field stays empty for the person. If a name is taken, ` 2`, ` 3`, … is added; if invalid, the field asks for one. Name rules: PRD RF-15b.

Example `.upriv/vaults/my-encrypted-notes/vault_settings.toml`:

```toml
[vault]
id = "my-encrypted-notes"
display_name = "My Encrypted Notes"
order = 1

[backup]
enabled = true
retention = "keep_last"
keep_last = 2           # default; each close that writes a zip deletes the oldest ones past this number
skip_unchanged = true   # default; off writes a zip on every close. Workspace file is not a change.
keep_current = true     # default; with skip_unchanged, unchanged files still get a zip while no backup in the folder in use holds the vault as it is

[backup.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1, "inherit", "default"]   # first to last: every row, "inherit" (the app's list), "default"
next_number = 2

[[backup.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = ""
path = "/media/~/Backup"

[unlocked_folder]
when_encrypted = "inherit"   # every device, whichever choice is in use: inherit | on | off

[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1, "inherit"]  # first to last: every row, and "inherit" (the app's list)
next_number = 2

[[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = "SSD"
path = "/mnt/ssd"

[security]
overwrite = "keys"                # keys | none | all
hide_sizes = true
# password_changed_at = "..."     # set by app on change-password; omit until first change

[auto_close]
enabled = true
idle_minutes = 15
when_busy = "wait"                # or "close": stop a file manager import, then close

[clipboard]
enabled = true
clear_minutes = 2                 # 1..=1440; disabling turns off only the timer (close still clears)

[file_manager]
confirm_delete = true             # ask before deleting a file or folder
confirm_suspicious_links = true   # ask before opening suspicious Markdown or PDF links

[seven_zip]
encrypt_file_names = true
compression = "none"      # none | low | medium | high
```

**`compression`** applies when a `.7z` is exported (vault settings and the create wizard show the same four choices). **Default:** `none`.

| `compression` | `sevenz-rust2` coder |
|---------------|----------------------|
| `none` **(default)** | AES + Copy |
| `low` / `medium` / `high` | AES + LZMA2 at level 1 / 5 / 9 |

**The storage value per vault** (`VaultStorage`: the mode and `plain_files`) is sealed in the index (`storage`, written only when not the default) and copied to `vault_settings.toml`, whose three comment lines above `[storage]` say so (the `vault_settings.toml` a copy of the vault carries has none, §3.2.4):

```toml
# A copy of the storage choice sealed inside the vault, read before the password.
# Change it on the vault's Storage screen. If the two differ, the vault opens
# encrypted and the choice goes back to the default.
[storage]
mode = "encrypted"   # encrypted | plain_text
# encrypted  — rest = store/; open: decrypt in RAM (FUSE / in-app FM)
# plain_text — rest = store/; open: plaintext unlocked folder; lock closes + wipe
plain_files = "chosen"   # chosen | whole — what a plaintext folder holds
# chosen — starts empty; the file manager sends files (vault_plain_send)
# whole  — every open writes the whole vault to the folder
```

The copy serves what runs before the password: the list's badge, "Where should the files go?", the attach, and Info. A missing value, a missing section, and a value Upriv does not know read as the default (`encrypted`, `chosen`), in the index and in the copy, so the vault still lists and opens. Writers of the copy: the create, a vault copy (from the `vault_settings.toml` it carries, or the default), the Storage change (§3.2.3c), an open's reset (§2, open step 7), and the rebuild of the tree. `vault_settings_save` stores the `[storage]` already on disk whatever it is sent.

**RAM capacity (`encrypted`):** decrypted logical content is held in **RAM** while the vault is **open**. **`upriv-core`** must treat insufficient memory as a **hard failure** — open, edit, or close abort with a user-visible error; **never** silently spill plaintext to disk in `encrypted` (RF-49). UI: **`warning.encrypted_ram`**, **`warning.plain_text`**. When RAM cannot fit the vault, split vaults or choose **`plain_text`**.

**Discovery:** the vault list reads every `.upriv/vaults/<id>/vault_settings.toml`. No fixed list in code — a new vault is a new `vaults/<id>/` folder.

#### 3.2.2 Vault metadata (storage decision)

User-facing metadata that is **not** sync state:

| Field | Where stored | Why |
|-------|--------------|-----|
| `display_name` | `vault_settings.toml` → `[vault]` | User-facing vault name; readable without unlock |
| `order` | `vault_settings.toml` → `[vault]` | User-controlled display order in vault list; optional (non-negative integer) |
| `hidden` | `vault_settings.toml` → `[vault]` | Whether the vault is hidden from the default list view |
| Password (secret) | **RAM only** (v1 `encrypted`) | RF-24 — never in any vault file |
| Sync hashes, close time | `persistence.json` | Operational manifest — rewritten on close |

**Not used for user-facing metadata:**

| Location | Reason |
|----------|--------|
| `persistence.json` | Machine sync state (hashes, timestamps) — mixed concerns; file changes every close |

**Limits:**

| Field | Max length | Empty |
|-------|------------|-------|
| `display_name` | 64 chars | Invalid — required |
| `order` | — (non-negative integer) | omit → sort after explicit values, then by `display_name` |

**Create-new wizard (not import):** display name (with guidance advising a discreet name that does not reveal what the vault holds, since the name is not encrypted and appears in the list, the vault's folder, and backups, and a line saying that the vault ID is made from it) + password + confirm password (required). One line under the password says when it is objectively poor (§3.2.3b); any password is accepted.

**Wizard steps** (`CREATE_VAULT_STEPS`, desktop and mobile): **Source**, **Name**, **Password**, **Settings**, opened in any order from the step bar, whose steps are equally wide. Each step starts at its top.

- **Name** says why a name cannot be used as it is typed: a character or an ending the rules refuse, or a name another vault has (`duplicate`). An empty name says so once the person tries to go on.
- **Footer.** Back at the left, on every step after Source. At the right, **Create vault** on every step, with **Next** beside it on the first three (on Password, that button reads **Settings**). The window's X closes it.
- **Create** is on from any step once Source, Name, and Password miss nothing (`createVaultEssentialsReady`). When a setting still stops the vault (`canSubmitCreateVault`), the press goes to the Settings step, opens every section that holds a problem, and brings the first one's reason into view (`useOnRefusedCreate`), at every press. On the last step Create stands where Next was, so a press within `ROW_ROLE_GUARD_MS` of Next does nothing: the second half of a double click never creates the vault.
- **Settings** starts on the defaults, or on what the chosen file carries: Unlock effort, Backup, Storage, Unlocked folder, Auto-close, Clipboard, List (group, order, Hide this vault), File manager, Privacy. Each section starts closed with its choice on its header (`createVaultSectionSummary`), and opens by itself when a problem shows up inside it, and at each refused Create (`useOpenOnProblem`). `confirm_changes` is not offered: it is on in every new store.
- **Group and visibility.** A vault that joins a group takes the group's visibility, and a group made here always shows, so Hide this vault is locked, with the reason, while the vault joins one (`createVaultVisibility`).

**Vault settings:** concise guidance under the vault display name (when unlocked) reminding the user that the name is not encrypted and to avoid revealing what the vault holds.

**Unlock UI:** asks for the vault password. Never pre-fill password.

#### 3.2.3 Change password

Available in vault settings (**Password** area in UI; stores `[security] password_changed_at`). Edit-policy gate is **`vault_closed`** — vault must be **closed** (not open, opening, closing, or recovery). User **always** enters the **current password** (never inferred from session alone).

**Why closed-only:** an open session must not race the conversion or the header writes. Recovery is out of this flow (same as `action.change_password` / `action.finish_password_change` / `change_kdf` in `edit-policy.json`). Every change makes a new key and re-encrypts the vault; there is no other kind. The full protocol (crash states, stop, the 8-key limit, who can open what) is in SECURITY-CRYPTO.

| Step | Action |
|------|--------|
| 1 | User enters **current password**, **new password**, **confirm new password** (new ≠ current; bytes exactly as typed). One line under the new password says when it is objectively poor (§3.2.3b). **Back up first** is on each time the window opens; off, a warning shows and the change still runs |
| 2 | UI shows the time note, **`warning.password_loss`** (the create wizard's Password step shows it too), **`vault.change_password.stop_note`**, **`vault.change_password.crash_note`**, **`vault.change_password.unreadable_note`**, and **`warning.password_change_backups`** — existing backup zips keep the password from when each snapshot was created |
| 3 | **`upriv-core`** (`vault_change_password`, a job on the keys lane, no time limit): vault closed, no leftover plain-text folder, no change pending, no delete started, new password differs; verify the current password (same 5/60s unlock throttle as open). Free space for the largest file, twice the index, and 16 MiB, or `password_change_space_short` with the sizes |
| 4 | With the switch on and room for it, a zip of the store as it is goes into `saves/` (data folder, or the backup folder in use when the data folder has no room) before anything in `store/` moves; no room, or a failed zip, and the change goes on without it, saying why (`backup_skipped`). Meanwhile the row shows `backing_up` and the Backups window the zip's bar with its own Stop (`job_skip_backup`): that Stop removes the partial zip and the change goes on without it (`backup_skipped` `stopped`); the row's Stop and the Password window's end the change |
| 5 | Move unnamed blobs to `unclaimed/`; free keys down to 6 when the header holds more; derive the new KEK (same cost, new salt) and make the new key; write `change` into both header twins; seal the index under the top block's pair with the first batch's new ids in `released` |
| 6 | Convert batch by batch (64 MiB at most, within the free space): each file into a new blob under the new key, an unreadable chunk carried byte for byte with key id 0; flush, seal under `change`'s pair, delete the old blobs once that seal is flushed. The window shows the step, bar, and elapsed time from `job_status` |
| 7 | Finish (refuses a stop): the header with the new key alone, the index with `key_copies_due` on, four atomic writes (index copy, header primary, header copy, index primary); update `content_hash`, set `[security] password_changed_at` (ISO 8601 UTC, millisecond precision), and mark the backup stamp so the next close writes a backup |
| 8 | The pass makes every key copy the final header's, in the same job, which starts over so Stop works again; a stop there leaves the change made and the job after the next open finishes it. The result says whether the backup was written or skipped, how many files hold unreadable parts, and whether key copies wait |

A **stop** after `change` was written leaves the old password, with the attempt's key kept for the files on it and a fresh write key the new password never held. A **crash** leaves a pending change: the new password settles it forward at the next open or rebuild, the old password cancels it only when nothing was converted, and otherwise answers `password_change_interrupted`. A settled change with files left on an older key is **unfinished**: the row says so, and the Password screen opens on **Finish** (`vault_change_password_finish`), which converts what is left with one password.

**Settings after the change:**

```toml
[security]
password_changed_at = "2026-05-30T18:00:00Z"   # omitted or empty until first change
```

Backups opened via Plan B or Upriv backups modal still require the **password active when that backup was taken**. Document in vault settings and backups modal footer.

**Desktop and mobile UI:** password area — `warning.password_change_backups`, `modal.vault_settings.change_password_help`. Submit calls `vault_change_password` through `usePasswordChangeJob`, which the vault list owns, so the change outlives the window and the row shows `changing_password`. Unlock effort calls `vault_change_kdf` (`{ id, currentPassword, kdf: { memoryMib, passes }, job }`) through `useKdfChangeJob`: the keys stay, the header and the name index are resealed with a new salt and cost in the same four writes, and the pass updates every key copy. Its derive at the new cost is a step of its own (`applying_effort`), after the unlock at the current cost, and takes as long as every unlock at the new cost will; the password change's derive of the new password is that step too. It writes no backup, and `password_changed_at` is not updated. The same effort is refused (`kdf_unchanged`), and its answer counts the backups that now open with less effort (`weakerUnlockBackups`). Each change screen asks for the vault's password above its choice, and while its job runs, the step, bar, and elapsed time take the screen's place.

**The Unlock effort fields** (`KdfCostFields`, desktop and mobile; the create wizard's Settings step and the Unlock effort screen; the logic in shared `domain/vault-settings/kdfInput.ts`): **Memory to unlock** offers 128 MiB, 256 MiB (Default), and 1 GiB, then **Another amount**; **Passes** offers 4, 8 (Default), and 16, then **Another number**. The last option's number input always shows, as every radio footer does, and typing in it chooses it.

| Part | Rule |
|------|------|
| Memory input | Digits and one separator, comma or dot, either the decimal one. Auto starts each window and reads up to 31 as GiB and from 32 as MiB. Explicit MiB and GiB preserve the typed number. Round to whole MiB and clamp to 32–8192 MiB. Each custom hint describes its own input |
| Passes input | Digits only, leading zeros dropped, 1 to 64 |
| The line under each input | How the number was read and what is saved: `= ` when exact, `≈` when rounded, both units from 1 GiB, the limit a number beyond one becomes, and what an empty input goes back to |
| Leaving an input | A number beyond a limit becomes that limit (in MiB for the memory), an empty input its last number; Save and Create leave both inputs first, so what is sent is what the line said |
| Range | Below each line, the text of the range the number falls in, and while the option is chosen its badge and tone: the memory below 128 MiB Less secure, 256 MiB Default, from 1 GiB More secure (with "phones may not open it" from 2 GiB and "phones do not" above 4 GiB); one pass Less secure, 8 Default, from 16 More secure, each count named as a multiple of 8 passes |
| A file's effort | A copied vault (from a `.zip`, a folder, or a backup) keeps its header's effort, shown locked (`archiveKdf`); with none known, no option is chosen |
| Reopening | An effort a radio has reopens as that radio; any other as the last option holding the number (`kdfChoiceFromCost`) |
| Elsewhere | The unlock window names the vault's effort before the password (`unlock.effort`, `kdfCostLabel`: "256 MiB, 8 passes", GiB from 1 GiB); Info shows Memory to unlock, Passes, and Lanes (always 4) in Cryptography; the new vault's README names it |

A derive refused for free RAM (`insufficient_ram`, details `needed` and `available`) shows both sizes (`insufficientRamText`, `sizedErrorMessage`), in the unlock window and every toast, and adds "or choose less memory" on the create and the Unlock effort change. A `.7z` import refused for free RAM (`insufficient_ram_import`, the same details) shows both sizes in its own message, which offers no lower memory: the archive sets what its decoders take (§5.1).

A new vault is offered only once it opens from the disk with its password. The create of an empty vault opens it (`open_store`, under the unlock gate) right after writing it, before its positions list and records; the open of an import that makes a vault (files, a folder, a `.zip` of documents or a plain-text one, a `.7z`, and the phone's import session through `vault_ingest_open`) comes before any file and does the same job, with no derive of its own. A wrong password at that open means the device did not derive the same key twice, most likely through faulty RAM: it answers `key_not_reproducible` (`error.key_not_reproducible`, which says nothing was created and suggests less Memory to unlock), logs `vault_key_not_reproducible` with the cost, and the vault is removed as any failed create is. A vault copy (from a `.zip`, a folder, or a backup) derives no key, so it has no such open.

Related: PRD **RF-58**, **RF-59**; i18n `vault.change_password.*`, `warning.password_change_backups`.

#### 3.2.3a Vault settings UI — field visibility (v1 desktop)

Settings modal edits `vault_settings.toml` but **does not mirror every key** — advanced or system-owned values stay in TOML with defaults.

| TOML section | Shown in UI | Hidden in UI (defaults / system) |
|--------------|-------------|----------------------------------|
| `[vault]` | `display_name`, `order`, `hidden` | `id` (the folder form of the name; a rename changes it). Layout dirs `store/` and `upriv-backups/<id>/` are not TOML keys. |
| `[storage]` | — (the **Storage** area, §3.2.3c) | The copy of the sealed value; a save keeps the one on disk |
| `[auto_close]` | **General / Auto-close:** close after idle time inside Upriv | — |
| `[clipboard]` | **General / Clipboard:** clear copied vault content after `clear_minutes` (1–1440, default 2) + platform limitations note | — |
| `[file_manager]` | **General / Vault:** `confirm_delete` (Ask before deleting files), `confirm_suspicious_links` (Ask before opening suspicious links) | — |
| `[security]` | **General / Privacy** (the last section; the create wizard shows the same section last on its Settings step): `overwrite` under the heading Overwriting (keys, marked **Recommended**, none, all), then a note, then `hide_sizes` (Hide file sizes); a plain-text vault adds a line on its folder's wipe | `password_changed_at` (set by app). Plaintext close overwrites the open folder whatever `overwrite` says; only Close now skips that. |
| Password / Unlock effort / Storage | Settings **areas** (not TOML sections): change password; change the Argon2id memory and passes; change the storage value | Cost lives in `store/header/vault.header`, never a `[kdf]` section; the storage value in the sealed index |
| `[seven_zip]` | `compression` (**none/low/medium/high**), `encrypt_file_names` | — |

**Lock:** session keys stay in RAM while the vault is open. Lock flushes with those keys.

**Storage mode warnings (UI):**

| Mode | Warning key | When shown |
|------|-------------|------------|
| `encrypted` | `warning.encrypted_ram` | Storage screen and the create wizard's storage section; Help → Security |
| `plain_text` | `warning.plain_text` | Storage screen and the create wizard's storage section; badge **Not recommended** (soft red, as less secure); plaintext while open |

Related: PRD **RF-UI-17**, §1.6.

**Window:** one press on **Save** (enabled only with unsaved edits) saves. General stays open, as App settings does, and its button reads **Saved** until the next edit; Group closes with a toast. Password, Unlock effort, and Storage ask for a second press and close once the change lands. Each part of a General save lands on its own (the new name, the settings with the folder lists, then the choices of this run), so after a failure only what did not save is still unsaved (`useVaultSettingsDraft`). Closing with unsaved edits asks: **Discard all and close**, or Keep editing, which closing again or a press on the window answers too. The rules for every window: [`windows.md`](../../.agent/rules/windows.md).

Related: PRD **RF-UI-04**, **RF-UI-15**.

#### 3.2.3b Password weakness check

Wherever a new password is typed (the create wizard, from scratch and for an import that wraps files in a new store; the new password of a change; a `.7z` export's **A new password**, checked against the vault's public text and its password), a line under the field, in the error text color, says what is objectively wrong with it, opening with "Weak password:". It goes away once it no longer holds. A space is no weakness but something to know, since a hidden password does not show it: every password field of the app (`PasswordInput`), new or not, says under itself, in the neutral text color, that the password holds one and where (`findPasswordSpace`). Only the field that confirms a new password does not (`confirmation`), since it repeats the one above it. Where a password already in use would be reused, the risk is in the reuse, so the line sits in that option and never under the field: **Same as the .7z** in the create wizard, once the `.7z`'s test passed (until then the password may be neither the file's nor the vault's), and **Same as the vault's** in a `.7z` export, as the vault password is typed. While that password is weak the option also reads **Insecure**, chosen or not. Upriv does not rate passwords: there is no score, no levels, and no "strong". Create, Change password, and Export accept any password.

| Part | Rule |
|------|------|
| Code | `@upriv/shared` `domain/password-weakness` (`findPasswordWeakness`, hook `usePasswordWeakness`, notice `PasswordWeaknessNotice`; `findPasswordSpace` for `PasswordInput`). Upriv's own code: no third-party package and no downloaded data. |
| Reading | Composed and in lower case. Combining marks and joiners are not characters. The first 512 characters are read, so a huge paste cannot freeze a keystroke. The vault always uses the whole password. |
| Idea | Every character counts unless something gives it away. What is left is added up: a digit is worth half, a Chinese character or a Korean syllable two, anything else one. The password is flagged when fewer than 8 are left, or when it has too few different characters: half its length, up to 8, which catches a few keys mashed over and over. |
| Patterns (`predictable`) | What the password already said, forward or mirrored (`####`, `abcabc`, `dog12dog34`, `kq8xx8qk`). A steady run in any script with an order (`abcdef`, `987654`, `абвгд`). Numbers that count, with or without text between them (`123456789101112`, `abc9abc10abc11`, `1950 1951 1952`). A layout whose columns move by fixed steps (`a1b2c3`, `aabbcc`). Keys that keep moving the same way on QWERTY, QWERTZ, AZERTY, ЙЦУКЕН, or a number pad, in a straight line (`qwerty`, `1qaz`) or hopping between lines (`1q2w3e4r`, `qazwsxedc`, `qweasdzxc`). The first characters of a pattern still count. |
| One word (`predictable`) | One word of up to 10 letters, with the capitals a word has (none, the first, or all), and everything else on one side of it: a number of up to 8 digits and at most two symbols (`Goddess1974!`, `Maria25121990`, `elizandra_1978#`, `123456christian`, `P@ki$tan2020!`). It is the shape most leaked passwords take and needs no word list, so it reads the same in any alphabet. Two words (`CasaAzul2024!`), any other mix of capitals (`RJMarta2024!`), something on both sides (`#Fernanda2023!`), and a longer number are left alone. |
| Common words (`common`) | A short list in the code: the word for "password" in the languages people use most, and a few bases (`admin`, `iloveyou`). Common substitutes are read as letters (`p@ssw0rd`). It stays short on purpose: a longer list would be partial in every language. |
| Public text (`public`) | The vault's display name (plaintext in `vault_settings.toml`), whole and word by word, as far as a password is read (512 characters). |
| Current password (`current`) | On a change, the current password, read the same way; on a `.7z` export's **A new password**, the vault password typed above it. The create wizard has none. |
| Length (`too_short`) | Fewer than 12 characters, a Chinese character or a Korean syllable counting as two. |
| Space (`password_space.*`: `edge`, `inner`, `both`) | A space of any kind in the whole password as typed: at the start or the end, in the middle, or both. Upriv accepts spaces anywhere and never trims them, so one pasted along with a password is part of it, and typing the password without it later is a wrong password. |
| Answer | When too little is left: `current` if the current password covered at least a third of the password, else `public` if the vault's own text did, else `common` if a common word covered any of it. Then `too_short`, then `predictable`. The answer is that one weakness, or none; a space is never one. A good password that holds one of those words is left alone. |
| Create | Pressing Create vault with a flagged password shows the same line in the wizard's footer, above the buttons and without moving them, and creates nothing yet, since the window closes on create. While it shows, the button is red, as an armed Stop is, and reads **Confirm creation**: the next press creates the vault. It has no time limit, since there is something to read. Back, another step, an edit, or a press anywhere in the step takes it down, and the next press on Create shows it again. A press in the notice's first `ROW_ROLE_GUARD_MS` is ignored, so the second half of a double click never answers it. |
| Change | Change password always asks: the first press shows what the change does, with the same line under it for a flagged password, and the button turns red and reads **Confirm change**. The next press starts it, unless it comes within `ROW_ARM_CONFIRM_AFTER_MS`. Finish, Unlock effort, and Storage ask the same way, with no password line. An Unlock effort with less memory than the vault's, or with fewer passes that more memory does not make up for (`changeKdfFormIsDowngrade`), says in the error color, under the fields and again in the confirmation, that it makes the vault less secure (`riskKey`, `vault.change_kdf.downgrade_warn`). |
| Export | An insecure vault export asks for a second press (`vaultExportRiskKey`, `useSecondPress`): the plain-text `.zip`, a `.7z` with **No password**, and a `.7z` whose password, the vault's or a new one, is weak. The first press, or Enter, shows why above the button, which turns red and reads **Confirm export**. The next one exports, unless it comes within `ROW_ARM_CONFIRM_AFTER_MS`. An edit, another option, another folder, or a press in the window takes it down. A store `.zip` never asks. |
| Limits | A long single word passes when it has no number on it, or has more than 10 letters, since no list of words is shipped. So does a word off the short list with something on both sides (`#Dragon1990!`), and a quote or a lyric. |
| Privacy | Runs in the UI on the value the field already holds and returns one of five names, or nothing, and where a space is. Nothing of the password is kept, logged, or sent to core. |

Related: PRD **RF-60**; i18n `password_weakness.*`, `password_space.*`.

**Random password generation (`password_generate`):** every new-password screen (create wizard, change password, and `.7z` export's **A new password**) offers a Generate button backed by `upriv-core::password::generate_password` using `OsRng` — defaulting to `[passwords].generated_vault_length` (18 characters, configurable 12–128) for vaults (Argon2id-protected) and `[passwords].generated_seven_zip_length` (20 characters, configurable 12–128) for `.7z` exports. Characters are sampled uniformly via rejection sampling from a 69-character ASCII alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ`, `abcdefghijkmnopqrstuvwxyz`, `23456789`, `!@#$%&*-_=+?`), excluding whitespace, quotes, slashes, brackets, `,`, `.`, and visually ambiguous characters (`0`, `O`, `1`, `l`, `I`), requiring all four classes and at least 8 distinct characters. Generating writes only to the primary password field, leaves it hidden, and clears the confirmation field. The UI makes up to 4 attempts if a draw ever trips `findPasswordWeakness` against the vault's public text or current password. App settings → Passwords (`[passwords]` in `app_settings.toml`) exposes the lengths with live exact entropy estimates (`generatedPasswordEntropyBits`), the copied-password clear timeout (`10..=600 s`), and a short explanation of the OS CSPRNG and entropy. Related: PRD **RF-60b**; i18n `action.generate_password*`, `modal.app_settings.section.passwords*`.

#### 3.2.3c Storage change

The **Storage** screen of vault settings (area `storage`, the `encrypted` glyph, after Unlock effort under More options of the row's Settings menu) is the one place the storage value changes after create.

| Part | Rule |
|------|------|
| Screen | The vault password, then the Encrypted and Plain text radios, starting at the copy in `vault_settings.toml`, as every change screen puts its password above its choice. Under Plain text, in its footer (always shown, dimmed until chosen): the **Only files I choose** switch and a note from `vault_unlocked_destination` with `mode` `plain_text` (the folder its files would be written to on this device, with the removable, network, or cloud warning; with none chosen, that the unlock will ask; with none answering, that folder). Change storage waits while the choice equals the copy or the password is empty. |
| When | The vault strictly closed (`action.change_storage`, `vault_closed`), with no leftover plain-text folder, no pending password change, and no delete started. While its own job runs the menu entry stays, beside General, so the screen reopens with its progress. |
| Job | `vault_change_storage` (`id`, `password`, `mode`, `plainFiles`, `job`), `JobKind::StorageChange`, the keys lane, no time limit. A choice equal to the copy is refused before any unlock (`storage_unchanged`). Unlocking (`JobStep::Unlocking`, under the unlock limit; a Stop lands right after Argon2, with nothing written). Finishing (`JobStep::Finishing`, final, `job_not_stoppable`): the index sealed with the choice and `content_hash` recorded, then the copy written, then the log line `vault_storage_changed` (`id`, `mode`, `plain_files`). No file is converted. The answer is the stored value (`storage`). |
| A crash | Between the two writes the values differ, so the next open resets (§2, open step 7): plain text never fills a folder the person did not choose. |
| UI | The vault list owns the job (`useStorageChangeJob`), so it outlives its window; the row shows `changing_storage`; a toast reports the change, and the row's mode follows (`applyVaultStorageMode`). Desktop and mobile alike. |
| Create and copies | Create seals the wizard's choice; a `.7z`, plain-text `.zip`, or files import makes a new store and seals its wizard's choice too. A vault copy (from a `.zip`, a folder, or a backup) keeps the sealed value it copies; the wizard shows that mode locked (`importsVaultCopy`, `vault.create.storage_copied`). |
| Rebuild | The rebuild of the tree seals the default and resets the copy; its answer carries `storageReset` when the copy was not the default, and its toast says so. A rebuild of the header alone keeps the index's value. |

**The unlock window** names the folder before the password, from `vault_unlocked_destination` (`id`, `mode`; the folder lane, saving and making nothing): a plain-text vault's folder with its class warning (`unset` opens "Where should the files go?" first; `unavailable` stops the unlock before the window with `unlocked_folder_unavailable`), and on desktop an encrypted vault's mount point while its folder is on, with a line when none is chosen or none answers (it still opens in the file manager). Phones mount no encrypted vault's folder, so an encrypted vault has no line there. The window opens at once and the line fills in when the lookup answers. Opening the unlocked folder takes no password: it exists only while the vault is open, which took the password.

Related: PRD **RF-43e**; i18n `modal.storage.*`, `vault.change_storage.*`, `unlock.folder.*`, `toast.vault_storage_reset.*`.

#### 3.2.4 Settings that change (design requirement)

The job writes `.upriv/deleting.json` atomically and flushes it before erasure. Version 1 holds `format_version`, `overwrite`, `outside_backups`, and `identities` (each vault's content identity by its folder name, read before anything is erased, so a Continue takes that vault's zips in `upriv-backups/<id>/` without the header it may have erased). Presence alone blocks entry. An unreadable or newer body gives `keys`, `false`, and no identity; an identity that does not read is absent, and that vault's identity is read again from its store. The mark is never quarantined and leaves last. Core checks for unexpected entries before unlinking it. If the final directory or link removal fails, core restores the mark with the recorded choices.

A vault's settings **are not fixed** when it is created. The person can change `[seven_zip]`, `[backup]`, `[auto_close]`, `[clipboard]`, `[file_manager]`, `[security]` in `vaults/<id>/vault_settings.toml`, and `[ui]`, `[passwords]` in `.upriv/app_settings.toml`, **anytime** — via UI or by editing TOML.

**Reading and saving.** Each operation reads from disk through `settings/tolerant.rs`. There is no settings cache. A save writes only known keys and replaces the file atomically.

At startup, on switching data folders or on returning to a lost folder, a separate pass checks `app_settings.toml`, `vault_groups.toml`, each vault's `vault_settings.toml` and the data folder list. Vault cleanup requires an idle store, no creation marker or other process holding the vault, and no conflicting vault ID. When an unclosed multiline string reports an error at the end of the file, recovery targets the opening line to keep later settings.

Only corrected files are saved. After staging the new file, Upriv checks the original bytes under the same lock it uses for replacement and quarantine. It skips links, newer files and files that changed. A failed save logs `file_cleanup_failed` without a toast. Entry continues and ordinary reads still recover usable settings in memory. Repeated probes of the active folder do not repeat this pass. JSON records and proofs are excluded.

- **Settings files** (the TOML files) ignore unknown keys and remove them on entry or save. A value that does not read takes its field's default, and the rest of the file is kept. A device group or row that breaks a rule is fixed when it can be (a row number that is 0 or taken takes the next free one, `next_number` rises above every row, a name over 80 characters is cut, an `order` that names a choice twice, a row that is not there, or not every row is settled, §3.5.1) and left out otherwise (a group whose key is not a device ID, another device's group whose `system` does not read, a row without a path). A path the rules refuse stays, and its row shows the problem.
- **Records** (`state.json`, `persistence.json`, and the `[deleting]` and `[importing]` marks of `vault_settings.toml`): each record reads on its own. One that does not read is never acted on, and leaves at the file's next write: a plain-text record keeps its vault locked (§7.1), and a backup record keeps the zip it names. A mark key holds its mark whatever its value says.
- **TOML recovery** drops invalid UTF-8 lines, then uses the parser's error location to drop one broken line at a time. A broken section header takes all lines up to the next section with it so its keys cannot land in the preceding section. Recovery stops after 64 parse attempts or an error without a location. Even at this limit a readable top-level future version prevents quarantine and replacement. Text inside multiline strings cannot supply a work mark. The same reader checks for a newer version before a save and reads carried settings. A partial recovery leaves the file in use without a notice.
- **Format numbers** missing or invalid (zero, negative, fractional or text) read as 1 in settings and records. Invalid numbers in proofs fail the read.
- **Corrections** are logged only on a successful read, once per launch per file. `file_read_corrected` includes `file` (`app_settings`, `vault_settings`, `groups`, `data_folder_list`, `state`, `persistence`), a vault's `id`, counts of `unknown`, `fixed`, `dropped` and `lines`, and `fields` with data keys and array indexes replaced by `*`. No dropped line, unknown name or value enters the log. Rejected backup records count as `dropped`. Unreadable unfinished work in `state.json` also logs `state_record_unreadable` once per kind (`files` or `creates`). Switching data folders resets these limits and the notice suppressions.
- **Quarantine** applies to damaged TOML with no usable table after recovery and to invalid JSON, including invalid UTF-8 and the wrong record file shape. Only a regular file still holding the failed bytes is renamed to `<name>.corrupt.<stamp>` (`_2`, `_3` while taken, `file_quarantined`). A replacement gets a fresh read, up to three reads total. A file that keeps changing or cannot be moved stays untouched. A missing `app_settings.toml` or `vault_settings.toml`, or one with no key at all, is written with its defaults (`file_recreated`). Each is a file notice, which the next `data_folder_resolve`, `vault_list`, or `vault_sessions_ended` answer carries (`fileNotices`: `kind` `quarantined`, `missing`, `record_unreadable`, `disk_error` (§7.1), `changes_lost` (§2.4), or `backups_stayed` (§2.9, with `folder` and `count`); `file`; `vaultId` and `vaultName` for a vault's file; `renamedTo`), each given to one answer only, and the list or the Gate shows it as a toast. A value that fell back to its default shows nothing. Recreating a quarantined file suppresses just that recreation's missing notice.
- An I/O error is not a parse error: nothing is renamed, and the error stays what it is.
- **A file a newer Upriv wrote** (a `format_version` above this Upriv's) is protected against writes, renames, moves and deletion except during explicit deletion of the entire containing data folder, or where the person chose it in Overwrite files (`file_too_new`, with `file` and `formatVersion`), and stops only the work that needs it. Core keeps the files it met (`settings/too_new.rs`) until a read finds them readable or gone, logs each once per launch at each number (`file_too_new`), and every `vault_list` and `data_folder_resolve` answer names them (`tooNew`: `file`, `vaultId` for a vault's file, `formatVersion`, `readsUpTo`). The screens follow it:
  - the vault list shows a banner while a file of the data folder is newer;
  - a vault whose `vault_settings.toml`, `persistence.json`, either header file, or `state.json` is newer carries `tooNew` on its row and reads **Needs a newer Upriv**: locked, the row does nothing and offers only Info; unlocked, it keeps its Lock (a close skips the record, backup, and rotation, `persistenceSkipped: too_new`). A newer `vault_settings.toml` lists the vault by its folder's name;
  - a newer `app_settings.toml` opens the data folder with defaults (`onDisk` true). App settings is read-only and changes elsewhere stay in RAM. On desktop and mobile, **Where should the files go?** disables both app choices with the same explanation. The vault's own folder stays available.
  - a newer data folder list is read as Default for this device: the Data folder window and Setup lock the list with a line, and Continue with no change makes a data folder at Default and leaves the list's bytes;
  - newer groups list the vaults with no groups, with a line, and the create wizard's group fields are off; any other failure to read them toasts and lists the vaults too;
  - a newer `.upriv-workspace.json` opens the file manager with no layout and one toast on desktop and mobile. Writes on dismiss and close wait for a successful read and restoration, including checks of saved paths. Missing or malformed layouts may be replaced. Detecting a newer layout blocks writes for the rest of the vault session.
  - a newer `upriv-backup.json` is counted in its folder's section (`tooNewCount`) and excluded from listing, rotation and individual deletion. Delete vault refuses while one would go;
  - a vault whose header is newer, in a `.zip`, a folder, or a backup, is refused before anything is made (`import_file_too_new`), and a carried `vault_settings.toml` that is newer turns the wizard's settings switch off for good (`settingsTooNew`), so the vault takes the defaults;
  - a newer `.upriv-plain` keeps its vault from opening on that device (`plain_folder_unreachable` with `reason: too_new`), and its files stay.
- A default never lands on the side that does less: with no `index_hash` on the zips' records the next close backs up, with no `spans_overwritten_save` it overwrites every dead span, and with no Overwriting mode the mode is `keys`.
- Each settings file starts with its title and a warning about automatic cleanup on entry and save (§3.1). The `vault_settings.toml` a store `.zip`, a backup, or a `.upriv-meta/` carries has a warning of its own: it is a copy, read when a vault is made from it. Record files start with `format_version` and carry no warning.

**When changes take effect**

| Field / section | Vault closed | Vault open |
|-----------------|--------------|------------|
| `[seven_zip]` (`compression`, `encrypt_file_names`) | Next `.7z` export | Next `.7z` export (export needs the vault closed) |
| `[backup]` | Next close | Next close |
| `[auto_close]` | Next open | Next settings read while open (about 15 s). The current idle clock is kept |
| `[clipboard]` | Next open | Immediate (`reconfigure_for_vault` updates any active timer for the vault) and next copy |
| `[file_manager] confirm_suspicious_links` | Next suspicious external link | Next suspicious external link |
| `[file_manager] confirm_delete` | Next delete in the file manager | Next delete (read on each delete) |
| `[security] overwrite` | Next closed-vault job, delete of backups, or Delete vault (its window's starting choice) | Next delete, edit, or close (each take-out reads it) |
| `[security] hide_sizes` | Next open, whose pass converts the blobs | Next open |
| `[vault] order`, `[vault] hidden` | Immediate (UI / list) | Immediate |
| `[security] password_changed_at` | Set when change-password succeeds (**vault closed**) | **Blocked** — close vault first (`vault_closed`) |
| `[storage]` | Only through the Storage change (§3.2.3c), which seals the value first; a hand edit makes the copy differ, and the next open resets both to the default | **Blocked** — close vault first (`vault_closed`) |
| `[vault] display_name` | Only via **`vault_rename`** (updates the label; folder and `id` change when the folder form does) | **Block** — close vault first |
| `[vault] id` | Only via **`vault_rename`** (folder + `vault_settings.toml` + records in `state.json` + groups/`last_opened` remap) | **Block** — close vault first |
| `format_version` (every settings file) | Fixed layout; not user-editable | Same |

**Forbidden**

- Assume the settings are read only at vault creation.
- Eternal cache without checking TOML `mtime`.
- Rename `id` with a session present without a migration wizard.
- Change `[vault].id` or `[vault].display_name` through `vault_settings_save` — use **`vault_rename`** (a save of General calls it when `display_name` is dirty).

**UI (v1+):** “Vault settings” screen edits same TOML (not parallel JSON structure that diverges).

**Name uniqueness and consistency (required):**

| Rule | Validation |
|------|------------|
| The id is the name's | `[vault] id` is the folder form of `display_name` (§3.2.1). Core refuses a create whose id is not its name's, and a name edited by hand to one that makes another folder reads as the id |
| One name for each folder | A name is taken while a vault's folder, a folder of another vault's backups that waits for that vault's new name, or a folder of `upriv-backups/` with something in it that is not Upriv's own, has its folder form. Core refuses it on create, import, and rename (`vault_name_taken`, with `id`, `reason` of `vault`, `waiting_backups`, or `backups_folder`, and the `vault`), before it makes or moves anything. A name that only a waiting folder holds is free once that folder moves, so core moves it first, and refuses when it cannot, with the `folder`, `why` (`away`, `not_renamed`, `other_device`), and the `device`. The names no row shows come in `takenNames` of `vault_list`, so the fields say why as the person types (`vaultNameMessage`; a waiting folder's only once core refuses it), and a suggested name takes the first free ` 2`, ` 3`, … |
| The drive keeps the letters | On Linux, a FAT drive mounted without UTF-8 gives names back with other letters. A name whose id has any beyond ASCII is refused there (`vault_name_not_on_drive`), and `vault_list` answers `lettersLost` when such a drive hides a vault that is on it, which the list says in a line |
| Folder = `id` | `vaults/foo/vault_settings.toml` holds `[vault] id = "foo"`. A missing or empty id reads as the folder's; one that differs fails the load, and the folder recovery (§3.2) gives the folder its id or leaves a copy out |
| Valid `id` | `vault_id_is_valid`: 1–64 characters, already in the folder form, not a Windows device name, and no name of Upriv's own folders. A group's id is an internal slug (`[a-z0-9-]`) that names no folder and takes `-2`, `-3`, … |

**Files per vault:**

| Path | Use |
|------|-----|
| `vaults/<id>/store/` | Vault body at rest |
| `vaults/<id>/store/positions.json` | The positions list: run starts of each blob of the tree, or `old`, and the hash of the index beside it, readable with no password; no length, size, count, name, or path. Written by the create, every close, and every closed-vault job; removed by every open (§2.10) |
| `vaults/<id>/erasing/` | The waiting folder: blobs the vault let go of that wait for an overwrite of every byte (`<file id>.blob`). Erased by each normal close and closed-vault job with no key in RAM, removed by Close now, gone once empty. Not in backups, store zips, or Export data folder; Vault Info counts it |
| `vaults/<id>/unclaimed/` | Unclaimed data: ciphertext no file of the tree names, moved there by an unlock (§7.1). Removed once empty: after the last put back or delete, or by the unlock. A folder that still holds anything, such as a file another app left, stays |
| `upriv-backups/<id>/rotating/<stamp>-<id>.zip` (beside `.upriv`) | Stored zip of `store/` in `<id>/` (`[backup]`); a pinned backup is in `saves/` beside `rotating/` |

**Open vaults:** an unlocked folder exists only while its vault is open (or as a plain-text leftover with its record); `.upriv/state.json` lists open vaults (several at once).

#### 3.2.5 Auto-close on inactivity

**Per-vault** settings in `[auto_close]`:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | bool | `false` | Enable automatic close |
| `idle_minutes` | u32 | `15` | Idle time until close. The app uses 1..=1440. A save writes that range |
| `when_busy` | `"wait"` \| `"close"` | `"wait"` | What a due auto-close does while files still import into that vault's file manager: wait for them, or stop the import (`job_stop` with `by=auto_close`) and close |

Sixty seconds before the lock, the app shows one notice. That lead is fixed; it is not a vault setting. A 1-minute idle warns 30 seconds before, so the notice is not shown on every action. Several vaults that reach the notice together share one toast. A notice waits while another idle toast is still on screen. The notice leaves full screen first (`leaveFullscreen`: an image's, a video's), so it shows.

The clock is the device time since the last action inside Upriv. It lives in the app process, not in `.upriv/state.json` and not in the daemon. There is no separate idle detector.

**What resets the clock:** pointer, key, and scroll on the desktop; touch and typing on the phone; audio or video playing in the file manager, as one action when it starts and every `MEDIA_ACTIVITY_MS` (30 s) while it plays (`usePlaybackActivity`). Paused playback is not activity. One action resets every open vault that is not already due.

**What does not reset:** focus, opening the app, returning from another app, and edits in the mounted folder.

**Sleep and time away.** General setting `lifecycle_keep_open_on_wake` (default off). Off: that time counts, and a vault can already be auto-closed when the user comes back. On: only time the process is actually running counts. Desktop sleep is `powerMonitor` suspend/resume. The phone treats leaving the app as a pause. A vault that was already due while Upriv was on screen still closes. Killing the process is an unclean close, not an auto-close.

**When the deadline is reached:** an open or close already running or waiting for that vault is waited for (a retry every 5 s). A file manager import is waited for with `when_busy = "wait"`; with `"close"` it stops (`job_stop` with `by=auto_close` for the file being written) and the close follows. Save unsaved editor drafts, then run the same close as a manual lock (`reason=auto` on `vault_closed`). No dialog. A failure restarts that vault's clock only. After a successful auto-close the row says Auto-closed until the vault is opened again or locked by hand.

### 3.3 Path resolution

```rust
struct DataFolder {
    root: PathBuf,  // absolute, canonicalized
}

impl DataFolder {
    fn vault_dir(&self, vault_id: &str) -> PathBuf {
        self.vaults_dir().join(vault_id)
    }
    fn vault_store_dir(&self, vault_id: &str) -> PathBuf {
        self.vault_dir(vault_id).join("store")
    }
    fn backups_dir(&self, vault_id: &str) -> PathBuf {
        self.root().join("upriv-backups").join(vault_id)
    }
    fn vault_settings_path(&self, vault_id: &str) -> PathBuf {
        self.vault_dir(vault_id).join("vault_settings.toml")
    }
}
```

**Rule:** paths under `.upriv/` come from code (§3.4), never from TOML. The only paths in `app_settings.toml`, `vault_settings.toml`, and the data folder list are the rows the user added (§3.5), stored absolute, or as `content://` trees for a phone. Use `std::path` for this machine's paths — never concatenate strings with `\` — and string rules for a row of another device's system (`folder_list/path_rules.rs`).

### 3.4 Fixed layout

```rust
const SETTINGS_REL: &str = ".upriv/app_settings.toml";
const VAULTS_DIR_REL: &str = ".upriv/vaults";
const STATE_FILE_REL: &str = ".upriv/state.json";
const LOGS_DIR_REL: &str = ".upriv/logs";
const RUNTIME_DIR_REL: &str = ".upriv/runtime";
```

A `.upriv/` folder with `deleting.json` is reserved for Continue. Other `.upriv/` directories count as data folders whatever they hold. Keep readable settings after dropping broken lines or sections. Only a file that cannot be salvaged is quarantined. Missing settings read as defaults until a save, the next resolve or an apply writes them (§3.2.4).

Every file Upriv keeps there:

| Path | What it is |
|------|------------|
| `app_settings.toml` | The data folder's settings (§3.1) |
| `vault_groups.toml` | The vault groups (§3.2) |
| `state.json` | Open sessions, plain-text records, unfinished creates (§3.2) |
| `deleting.json` | Pending data folder deletion (§3.2.4) |
| `logs/` | Session logs (§3.1 Logs) |
| `runtime/<id>.lock` | A vault's lock while this process works on it (§2.5) |
| `vaults/<id>/vault_settings.toml`, `persistence.json`, `store/`, `unclaimed/`, `erasing/` | One vault (§3.2) |
| `<file>.corrupt.<stamp>` | Unrecoverable TOML or invalid JSON, set aside beside the original path (`_2`, `_3` when taken) and started over with defaults. In `store/header/` or `store/index/`, what stood in the place of one of its files and is no file (SECURITY-CRYPTO) |
| `<name>.tmp.<pid>.<nonce>` | One atomic write of `<name>` not finished. The first write of `<name>` in a run removes the ones another process left; a header's or an index's is erased first by the vault's Overwriting mode |
| `<name>.old.<pid>.<nonce>` | A replaced file set aside on Windows or in a storage-access folder until its overwrite. The next save of a header or index erases any such copies a crash left. Export data folder skips names containing `.old.` |

Beside `.upriv`, in the folder that holds it:

| Path | What it is |
|------|------------|
| `README.md` | What the data folder holds and how to move it, in English (`paths/UPRIV-FOLDER-README.md`). Written with every new data folder; removed by Delete data folder only while its bytes are Upriv's text |
| `upriv-backups/<id>/` | The vault's backups in the Default folder choice of its backup lists: `rotating/`, with its `README.md`, and `saves/` (§2.9). Owner-only, made with the first zip; a rename of the vault moves it. `upriv-backups/` itself holds its `.upriv-folder.toml` (§3.5.1) |
| `upriv-unlocked/` | Beside the data folder's unlocked folders while open (§3.5.2) |

The data folder list (`.upriv-data-folders.toml`) sits in the app home, outside every data folder (§3.3).

### 3.5 Folder lists

The data folder, the unlocked folders, and the backup folders each keep a saved list of folders, kept per device (core `folder_list/`, shared `domain/folder-lists/`). The order of a list is the whole rule: Upriv uses the first folder that works, from the top down, asked again at each use, and never changes the order. A data folder carried between machines finds each machine's own folders again, with no setup.

#### 3.5.1 Model

- **Device.** One machine or phone, named by its device ID: 32 lowercase hex characters, the first 16 bytes of HMAC-SHA256 keyed by the OS machine ID over `upriv-device-v1` (`device.rs`; Linux `/etc/machine-id` or `/var/lib/dbus/machine-id`, Windows `MachineGuid`, macOS `gethostuuid`, Android `ANDROID_ID` through `device_identity_set`). Only the ID is stored. When the OS gives none, 16 random bytes in a `device-id` file in the per-user app folder stand in; with neither, the device is unknown that run: the lists cannot change and are not used, the defaults apply, and a plain-text vault does not open (`device_unknown`). Each list keeps its own group per device. Upriv reads no name of the computer or phone, and stores none (under X11 the clipboard's connection reads the host name to find its Xauthority entry, and keeps it nowhere). One active data folder owns the shared device registry in `app_settings.toml`. Each `[devices.<id>]` stores the system, a positive number and an optional nickname. Show the nickname or the system and number (omit 1), followed by the first five ID characters. The external data folder list only consults the active registry. The first nickname from a backup or unlocked list can create an empty app group. Empty groups count. A complete scan of both app lists and both lists in every vault releases a reservation after its last group disappears. A scan that skips a vault (being created, unreadable, or salvaged) only numbers the groups it found and releases nothing. Allocate the smallest free number per system. Recovery and backup records can remain without reserving a name or number.

Desktop writers use `~` for the account home and, on Linux, `/media/~` or `/run/media/~` for the account component. The owning device resolves its own markers for use. One line under a row's folder says how the path is saved when that differs from what the field holds, or, for a path already saved with a marker, where it leads on this device. Another device's rows are text here, used only on their own device; nothing copies them into this device's list. A marker alone grants no access. Folder names below it, nicknames and device tags can identify a person. Logs omit nicknames and OS details. Whole-folder ZIPs keep the session log directory empty unless Include logs is on, and exclude their own pending operation. Each vault's `persistence.json` in one keeps only the zips that vault wrote in the data folder, with its unfinished deletes and the folders they name, so a vault in the copy never rotates or deletes a zip the original counts in a backup row's folder; one a newer Upriv wrote goes as it is. A vault's copied `vault_settings.toml` in a backup, a store zip, or `.upriv-meta/` holds no folder list. Existing archives and custom files can contain personal information.

- **Destination approval.** The sealed index stores a random key per device and HMAC-SHA256 bindings over scope, group membership UUID and effective destination. Recreating a group invalidates a previous binding. Beside remains relative to the data folder. An approval is for a path: a folder found on another drive letter or mount point is asked about once there, and every approved folder still in the lists stays approved, so going down the list and back up asks nothing. An attach that answers `needs_confirmation` is asked again with the person's `decision` (`answer`, and the `path` the prompt showed): `approve` seals that folder for this device, and `approve_always` also turns off `confirm_changes` for the vault on every device; when the files would go to another folder by then, the answer is `needs_confirmation` again, with that one. `reject` sets an encrypted vault's switch to `off` and leaves it open in the file manager; a plain-text vault, which wrote nothing yet, ends its session, and the UI asks where its files should go. `confirm_changes` (**Confirm new or changed folders**, on by default) is sealed in the index; `[unlocked_folder] confirm_changes` in `vault_settings.toml` is a copy that never decides, and the setting changes only while the vault is open.
- **Recovery.** Backup folders resolve by their path on the device, then by their folder ID. Plain folders and mounts require the original Upriv folder ID. An unfinished export has a unique operation ID, an exclusively opened handle and file and directory identity evidence. An export with no encryption requires a persistent device ID and recoverable local filesystem identity. Storage-access trees currently lack this proof.
- **Device group:** `system` (`linux` / `windows` / `macos` / `android` / `ios`, `DeviceSystem`), `order`, `next_number`, `rows`. A group is made the first time a device's list differs from the defaults and stays until another device removes it: removing its rows or putting the default first again keeps it, with its numbering.
- **Row:** `number` (given when made, never reused while its group exists), `name` (up to 80 characters, empty for none), `path`, and `id` (the ID of the folder Upriv made there; only core writes it, and an edited path drops it). `name` is a copy of the folder's own. Names may repeat; paths may not. A row with no name shows "Folder N" in its list (`rowLabel`), N being its place there, so the label follows the card as it moves, and a row marked for removal keeps the one of its saved place. Anywhere else (toasts, notices, Info, As App settings, Move) it shows its place and its path, "Folder 2 (/media/~/USB)" (`choiceNameLabel`, `choiceLabel`); a named row shows its name alone. Nothing writes that label into a file, and the log names a row by `number`.
- **Order:** every choice, first to last, a row by its number and a fixed choice by its name. `settled_order` (Rust and TypeScript, contract `list-order-cases.json`) settles what a file or a save holds: each choice once; a row it does not name goes after its last row, or at the top when it names none; each fixed choice it does not name goes at the end, but the optional one (`beside_data_folder`) stays out; a row that is not there goes.
- **Lists:**

  | List | Where | Choices | A device with no group |
  |------|-------|---------|------------------------|
  | Data folder | `.upriv-data-folders.toml` in the app home, `[devices.<id>]` | rows, `default` | `default` |
  | Unlocked folders, app | `app_settings.toml` `[unlocked_folders.devices.<id>]` | rows, `beside_data_folder` (optional) | no folder |
  | Unlocked folder, vault | `vault_settings.toml` `[unlocked_folder.devices.<id>]` | rows, `inherit` | `inherit` |
  | Backups, app | `app_settings.toml` `[backup_folders.devices.<id>]` | rows, `default` | `default` |
  | Backups, vault | `vault_settings.toml` `[backup.devices.<id>]` | rows, `inherit`, `default` | `inherit`, `default` |

- **Paths** (`path_rules.rs`, contract `folder-path-cases.json` shared with TypeScript): valid for the group's system with string rules (absolute on Linux and macOS, a drive or UNC path on Windows, a `content://` tree on a phone); the same path compared after trimming and dropping trailing separators, ignoring case on Windows and macOS (`folder_path_duplicate`, also against a fixed choice's folder); nothing inside any `.upriv`, also after percent-decoding a storage-access address (`folder_path_reserved`); no overlap (`folder_overlap`): a backup row never an `upriv-unlocked` nor inside one, an unlocked folder row never an `upriv-backups` nor inside one, and a data folder row neither; and nothing inside the folder Upriv makes for the same list (`folder_inside_upriv_folder`; the line under the row names that folder): an `upriv-backups` or `upriv-unlocked` itself is a row, `upriv-backups/<id>` is none. A backup row, the app's or a vault's, never repeats the data folder nor its `upriv-backups`, which Default folder names. The same row in both lists is allowed, and is one folder.
- **Links:** the folder a person chose may be a link, or sit under one, in the three lists. The row keeps the path as it was written, and what Upriv makes goes where the link leads. Each check of the folder, within its limit, runs the same rules again on the real place (`real_path_issue`), so a link into a `.upriv`, or into a folder another list keeps, is `refused`, and so is a backup row that leads to the data folder or its `upriv-backups`. Whether a cloud service syncs a folder is asked of both places. When a link of a backup or data folder row leads elsewhere later, its folder answers without the one Upriv made (`upriv_folder_gone`). Only the chosen folder may be a link: one in the place of an `upriv-backups`, an `upriv-unlocked`, or anything inside them is refused, never followed. A phone's picked folders have no links.
- **Exact paths on Windows** (`host_fs::exact_path`). Windows drops the dot or the spaces a name ends in unless the path starts with `\\?\`, so `notes.` would reach `notes`, or nothing. Core holds every folder whose files it lists by that exact path: the data folder, a row's folder, the folders its records name, and what an import reads. Every path that leaves core (an answer, a message, a saved record) is the ordinary text (`host_fs::path_text`), which Explorer and a terminal take.
- **The walk** (`chain.rs`, pure: `first_that_works`). Each list gives its folders first to last, each once: the data folder list and the app's lists as their order says, and a vault's list with the app's in the place of `inherit`. The first that works is used for that one time. Only the folder itself failing moves the walk on (missing, answering without the folder Upriv made in it, not answering, no permission, no room, a file too large for it, a file system that cannot hold an encrypted vault's unlocked folder, a path the rules refuse); anything else ends it. When none works, the answer names the first one and why. A backup asks at each backup, an unlocked folder at each unlock, and the data folder at each launch.
- **What the person hears.** `Switch` (`list`, `vault`, `to`, `skipped`: the first choice and why it is not used, or null when `to` is the first again, and `foundAt`; each row with its `number`, `place` in the saved order, whatever the choice of this run, `name`, and `path`) is answered, shown, and logged as `folder_switched` (`list`, `id` for a vault, `to`, `first`, `reason`, `found`; choices by row number or fixed name, never a path or a name) only when the folder in use is another one than last time, or the data folder was found in a place where this device did not open it last time (the log says `found=elsewhere`). What was used last is kept per device: `stand_ins` in a vault's `persistence.json` for its two lists (`{first, used}`, by names such as `app-2`, with no path), and `last_used` in the data folder list (`choice`, and `found_at`, the place, only when it is not the row's path). A new order says nothing: the person made it.
- **A folder that is gone.** A row's `id` says Upriv made a folder there. While the row's folder answers without it, the state is `upriv_folder_gone`: the drive is away and left an empty mount point, or somebody deleted the folder. Upriv makes none in its place, and the walk goes on. Taken off the list and added again, the folder is another row with no `id`, and the next use makes a new folder there, in one save too.
- **A folder that does not answer.** Each folder is checked when the window opens and when its path changes, never on a timer, since a check writes a file there. A saved row that is `missing`, `not_responding`, or `upriv_folder_gone` therefore says under its status what the person can do (`awayHintKey`: connect the drive, or remove the folder from the list, with no file deleted; for a folder that is gone, that adding it again makes a new, empty one) and offers **Check again**, which checks that folder alone while the others keep their status. A row that cannot leave the list (a vault open there, a list a newer Upriv wrote) shows the button alone; a phone's row with no grant shows Confirm alone, and confirming it checks the folder; a folder added or changed in the draft, a row marked for removal or for deletion, a fixed choice, and another device's row show neither. The first card of the data folder list offers the same button for any other problem another check may clear (`firstCheckAgain`), once per card.
- **Folder file** (`folder_file.rs`): `.upriv-folder.toml`, in the `.upriv` of every data folder, in an `upriv-backups`, and in an `upriv-unlocked`, a phone's too:

  ```toml
  # Written by Upriv. The ID and name of this backups folder.
  format_version = 1
  id = "3f0c…"          # 16 random bytes as 32 hex characters
  name = "Black SSD"    # empty for a folder with no name
  ```

  The first use of the folder writes it, only when none is there. The ID stays, but for the copy of a folder another choice of the list still has, which gets one of its own and keeps the name. A file that holds no ID is written again from what the row kept; an `upriv-unlocked` takes a new ID then, since a kept one, in a folder made on another drive, would prove a plain-text folder gone (§7.1). A file above 4 KiB, a link, or a special file is an error and stays as it is. One a newer Upriv wrote is never written, renamed, or removed outside Delete data folder; the folder keeps working, with its ID unknown and its name locked. Listing backups never reads the file, a use never waits for it, and a folder with another ID or none is used at its path as any other. An empty Upriv folder goes with this file and what an unfinished write of it left. The `upriv-backups` beside `.upriv` gets it with the first zip there, with an empty name: Default folder shows none, and no list or record keeps that ID. The first use of a row on a copy of it gives the row's folder an ID of its own. Delete data folder takes the file of each of its folders along, a newer Upriv's too. Export data folder and a vault's `.zip` leave every folder file out, so a copy never passes for the original, and an import neither counts nor copies one beside the vault.
- **Folder names** (`vault/folder_names.rs`). The folder decides its name, and the `name` of a row is the list's copy. At each use, what the file says takes the place of the copy, an erased name too; only a folder with no name, used by a row for the first time, takes the row's. `folder_status` and `data_folder_status` answer `name`: `text` (null while the copy stands), `locked` (`away`, or `too_new` for a newer Upriv's file), and `suggested` (for a folder with no name, that of the other folder Upriv made in the same place). A card shows the name typed in the draft, else the folder's, else the copy, and a copy the folder corrects is not an unsaved change. A new row starts with the folder's name or the suggestion once its check lands, never over a typed one. A change set names the rows the person named (`renamed`); the save checks the lists, writes those names into the folders outside the settings lock, each within `FOLDER_STATUS_CHECK_LIMIT`, then saves the lists with the names that landed. A folder not made yet takes the name at its first use. A refused name leaves the folder's own, is answered in `unchangedNames` (`path`, `reason`), and is logged as `folder_name_failed` (`list`, `row`, `reason`). A new vault's lists name their folders the same way once the vault is made. A rename follows the gate of its list. Another device's row holds an `id` once Upriv used it there, and its name is read only here.
- **Found elsewhere** (`moved.rs`, `volumes.rs`): once nothing of Upriv's answers at the saved path of a row or of a recorded backup folder, the folder with its ID is looked for at the same place on every other mounted drive (each end of the saved path below each drive's root, since which part of it was the drive is not known), each within `FOLDER_STATUS_CHECK_LIMIT`. Local drives are asked at once. A network share or a cloud drive is asked behind the answer, and what it holds is known the next time; the data folder search waits for it, since nothing else runs then. Two folders with one ID tell nothing and neither is used; one folder at two mount points is one. The path saved in the list stays, and `foundAt` carries where the folder is. Export data folder, Delete data folder, and its preview reach a row's data folder there too.
- **Editing.** Every edit is a draft until Save (App settings, Vault settings), Apply (Data folder window), or Continue (Setup). A new or edited row and every choice whose position differs from the saved order carry Not saved beside their names, in every device's group; the create wizard shows none, since nothing is saved yet. A save sends what changed per group (`ListChanges`: rows with `next_number`, the order, a removal); core reads the file again under its lock and applies it. Gates (`edit-policy.json`): data folder `root_idle`; app unlocked folders on this device `no_open_session`; a vault's unlocked folder group on this device `vault_quiet`; other devices' groups and both backup lists `anytime`. Each window checks its draft as core will (`rowProblems`: a new or changed path against its group's system, and once a group's rows change, every row against the others and the fixed choices' folders); a refused row says why under it, wears the attention border, and the window's Save, Apply, Continue, or Create waits. The create wizard checks every device's rows, since core writes a new vault's lists as they are. A removal of a device group from App settings writes `app_settings.toml` and every vault's `vault_settings.toml`, each atomically; the save names the files that did not change, and reopening the window shows them with Retry.
- **On screen** (`components/folder-list`, the same parts on desktop and mobile, over the shared `useFolderListEditor`). The list is one ordered list of cards with no radio. A card shows its place, its name with its badges, its folder (a phone's tree read as where it is, `folderShownName`: `Documents/Upriv`, or `1234-5678/Upriv` on a memory card; the address on hover on desktop), and its status. The fixed choice of the data folder list and of the backup lists reads Default folder. The saved choice core would use now wears **In use**, or **Next unlock** in the unlocked folder lists (`used` of `useFolderListUse`, from the saved rows' statuses; the data folder's from `data_folder_list`), never a row whose folder is new or changed, and no choice in the create wizard, where nothing is saved yet; the choice the draft leads to (`leads`; the one whose data folder is open after Apply or Continue, in the data folder list) wears the accent border; a vault's As App settings names the app's choice it leads to. Not saved marks changes to a choice’s fields or position. **The choice of this run** (shared `domain/folder-lists/session.ts`) goes before the order until Upriv closes. A press on a card, a folder just added too, or **Use this time** in its ⋯ menu stages it and marks it Not saved (the mouse over the card shows that action, or why it cannot be chosen); a press on the card that wears the accent border changes nothing, and the chosen card's ⋯ menu offers **Don't use this time**, which goes back to the folder in use or, for a choice already saved, to the order. A card that cannot be chosen says why, on the card and under that action in its menu: marked for removal, a path with an error, and in the data folder list a folder Upriv could not open now (its status), one being deleted or marked for it, or a data folder the environment sets. A draft keeps the choice while its card is in the list: adding, removing, renaming, and moving others changes nothing of it, a new path of its card goes along, and it says nothing while its card is first. Use always, another card, or the card's removal ends it. A move with no choice made keeps the folder in use as the choice, unless a folder just added is first. On desktop, right-click opens the ⋯ menu of a folder, backup or vault, or the group’s settings menu, in list and block views, and the next right-click closes it. It leaves selection and group expansion unchanged. Text fields retain their editing menu. The chosen card explains that the next launch uses the first available folder. An automatic fallback carries no session hint. Apply or Continue opens the selected data folder. Apply runs directly for an ordinary valid folder or a list edit. Deletion, creation, a missing drive and a cloud folder require confirmation. Save sends a backup or unlock choice after the lists, when it changed (`folder_session`, scoped to the data folder, list and optional vault: `set` is a choice with its row's path, or `null` to give it up; absent only reads it). Core keeps the choice and the path, no order, so it holds through every save while the list has that row with that path. Each backup or unlock tries it before following the saved order. **Use always** is a button before the ⋯ of every card below the first place (`UseAlwaysButton`), named with its folder, that puts the choice at the top: in another device's list too, and off, with the reason in its tooltip, on a choice that cannot go first. The first card keeps the button's room empty, so the ⋯ of every card lines up, and a list with one choice has neither. On desktop the focus goes to that card's ⋯, since the button is gone once its card is first. The ⋯ menu holds Edit, Open folder, and, under More options (§8.2.1), Copy path (a computer's folder; a plain copy nothing clears, with a toast), Remove from the list, and any entry that is off, with the reason under it; Beside the data folder has Take off the list. On desktop a Copy path button also sits beside each Open folder button (a folder field, Info, Backups). Add folder sits above the list, and a new row goes to the top. A choice the list leaves out waits below it, dashed, with Add to the list. A removed saved row stays dashed and struck through, with Undo, until Save. This device's name sits above its cards (its This device heading, or one compact line while the list is plain), with a pencil that turns it into an input in place (the default name as placeholder, the tag beside it, Save and Cancel, Enter and Escape); the name saves at once, since it belongs to the data folder's device registry. **Moving a choice** (`useFolderDrag`, `useFolderPosition`; fixed choices too): a grip by the card's border drags it to the card closest to where it is let go, and the pane scrolls while the drag is held near its top or bottom and the list goes on there (`edgeScrollBy`, faster closer to the edge); with the grip focused, the up and down keys move it one place, and on a phone a screen reader steps it. A Position typed in the editor moves the card at once, and a number past the list's end goes to that end. Every card that moved scrolls into sight (`scrollIntoView`; `RevealScrollView` on a phone) and stays tinted for 1.2 s, with no animation under reduced motion: at once after its grip or Use always, and 400 ms after the last digit of a Position, so "12" does not go by place 1. The Position field keeps the focus and its cursor: React puts them back on desktop, and on a phone, where a card that moves up leaves the screen for a moment and its field loses the keyboard, the field takes the focus again (`PositionField`). A list with one choice has no grip and no Position. Edit opens the name, the Position, and the folder under the row, or a fixed choice's Position alone, and closes them again (checked in the menu while they are open); the window's own Save, Apply, or Continue writes them, with no button of their own. A removal that asks opens its question there. Both open and close at the group timing (`Collapse`). A backup row on a cloud folder says that a zip there is only safe once it uploads.
- **Other devices.** Shown only when another device has a group in that list, each a collapsed card whose header names the device and its first choice there, with a ⋯ menu (Rename device, in place; Remove device under More options); its chevron turns as it opens. Opened, its choices show as cards in their order, each with its place, its grip, and the same ⋯ menu (Edit, Take off the list for Beside the data folder, and, under More options, Copy path for a computer's row and Remove from the list) and text edits checked against that group's system; no status; with no rows it says so, and Beside the data folder waits below them, dashed, with Add to the list, while the device's list leaves it out. Remove device marks the card (dashed, Will be removed, one line saying what Save takes, Undo) in its place among the devices, with no question: Save drops that list's setting for the device (its rows and their order; from an app list, every vault's list of that kind too), the device keeps working with the list's default, and no file is touched. A device made in this draft just goes. This device's group is never removed from this device. Nothing copies one device's rows into another's list. A phone's folder may be typed on another device inside the phone's own storage (`Documents/Backups`, saved as `content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FBackups`), or pasted as an address; the editor says what Save writes, and the phone shows Confirm until it holds a grant on that tree: its picker opens there, a different pick asks once before it replaces the row, and a cancel leaves the row as it was. A memory card or USB drive is picked on the phone.
- **Removing** a row or a device removes references only. An unlocked folder row is refused only while a vault is open there (`folder_in_use`), and so is a change of its path; the list knows it from the row's status (`openVaults`) and keeps that row's removal and path locked meanwhile, with why. A removal touches nothing on the disk, so the folder Upriv made there stays, empty or not. Only Delete vault removes the folders the vault's own rows led to, each once nothing of the person's is in it and no other row of this device names it, by its path or its ID (`vault/named_folders.rs`); settings that do not read count as naming it. Removing a backup group also drops that device's last-backup state.
- **Status** (`folder_status`, folder lane, one call per row, `FOLDER_STATUS_CHECK_LIMIT` 5 s): rows come from the files with no disk access, then each row's check: exists, writable (a `.upriv-check-*` file it makes, flushes, renames, and removes; after the first check of a folder in a run that passes, a thread of its own removes the ones a check left more than two minutes ago, after a crash or a drive pulled mid-check, re-arming the sweep if any younger check file remains, so the listing never holds up a check), and for a data folder `valid` / `empty` / `unrecognized` (it holds a `.upriv` that is not a folder) / `unreadable` (a phone also `unreachable`); then details: a data folder's vault count (hidden ones not counted) and size (`files_bytes` plus its backup zips), an unlocked folder's free space, open vaults, plain-text folders left there, and on Windows the exFAT/FAT warning, a backup folder's free space against the next zip, its zips, and whether a cloud service syncs it. A saved row found on another drive carries `foundAt`. Other devices' rows have no status. A check that decides which folder is used waits up to `FOLDER_SWITCH_CHECK_LIMIT` (30 s).

#### 3.5.2 Unlocked folders

`{row}/upriv-unlocked/{vault_id}/`, or `{data folder}/upriv-unlocked/{vault_id}/` for Beside the data folder; a row that already ends in `upriv-unlocked` is used as it is. Upriv writes its `.upriv-folder.toml` (§3.5.1) the first time it uses an `upriv-unlocked`. It removes the folder with that file once its last vault folder goes and no row of this device leads to it (records of plain-text folders under it that are proven gone are dropped first); when the folder cannot go after all, its file goes back. The list keeps the name, which the folder has again at the next unlock there. `[unlocked_folders] when_encrypted` (every device, off by default) and `[unlocked_folder] when_encrypted` (`inherit` / `on` / `off`, one switch for every device, whichever choice is in use) decide whether an encrypted vault gets one; a phone shows both switches unavailable. A plain-text vault always uses its folder; with no folder in its lists, "Where should the files go?" asks before the password (§8.2.2). An encrypted vault gets its folder from the attach (§2.4). Each unlock uses the first folder of the lists that works; a session keeps the folder it opened with, also when one above it comes back, and a change applies from the next open or close, except the app's switch turning on, which attaches every open encrypted vault at once (a mounted folder stays until its vault closes when the switch turns off). When a vault should get a folder on this device and neither its list nor the app's holds one, the settings window's list says so and wears attention; Save waits only when that window's draft creates the state, and the create wizard reports it as `unlocked_folder_unchosen`.

#### 3.5.3 Data folder list

Each saved choice with valid content offers Delete data folder. A marked choice shows Delete not finished and Continue. A marked folder that is the one to open answers `choice_failed` with reason `deleting` and the Gate skips automatic search. Remove from the list drops only the reference. Successful erasure removes the matching row and drops an empty device group. Android refreshes the tree list before releasing unused access. Every Android delete starts with all vaults idle because separate grants may refer to the same directory.

`.upriv-data-folders.toml` in the app home (TOML), written only while it holds a device group; Upriv runs one instance per machine, so it is the only writer.

```toml
# Upriv data folder list. Not a vault; holds no secrets.
# Written by Upriv. Edit only while Upriv is closed. At startup, on data
# folder selection or on save, Upriv removes unknown keys and broken lines.
# A broken section title removes its whole section. If nothing can be read,
# Upriv renames the file with .corrupt and starts over.
format_version = 1

[devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [2, 1, "default"]   # first to last: every row, and "default"
next_number = 3

[[devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = "USB drive"
path = "/media/~/USB"

[[devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 2
name = ""
path = "~/Upriv"

[last_used.3e301fc022fc5185e12822bc2a251f64]   # what the device opened last
choice = 1                        # a row number, or "default"
found_at = "/media/~/USB1"        # only when it was not at the row's path
```

A row names the folder that holds `.upriv`; on a phone, the `content://` tree of its grant, or the document address of its Upriv folder inside it, mounted at `/upriv-saf-root` while it is the data folder. `UPRIV_DATA_FOLDER` wins over the list and nothing is written for it.

**Where a picked folder keeps its data folder** (`paths/landing.rs`). For the folder the person picked or typed (P): (1) P holds `.upriv` → P; (2) a folder of P named Upriv in any case holds `.upriv` → that folder (several side by side on a disk that tells case apart: `Upriv` first, then the others in code point order); (3) P is itself named Upriv in any case → P; (4) P has a folder named Upriv → `.upriv` goes in it; (5) otherwise `P/Upriv`, made with `.upriv` in it (an entry `P/Upriv` that is not a folder: refused). Upriv never looks above P and only ever makes a folder named `Upriv`. The rule runs in a row's status check (`data_folder_status` answers `lands`: `inside`, the name of P's folder it landed in, or null; `newFolder`, the folder is still to make; `others`, how many other data folders it saw in P) and in `data_folder_apply`, which lands every new or edited row of this device and the row it opens, and saves the landed folder: a computer's path (in its `~` form), a phone's document address once that folder exists (a row whose Upriv folder is still to make keeps its picked address until the apply that opens it makes the folder). The duplicate check compares landed folders, so a pick of Downloads and one of `Downloads/Upriv` are the same row. Launch and the search use a saved path as it is: a row is never landed again behind the person's back. Default is worked out at each launch and never saved, with the fewest reads: the app home's `.upriv` first, then its Upriv folder's (a phone's Default is Documents/Upriv). Every new data folder gets a `README.md` beside its `.upriv`.

Launch (`resolve_data_folder`) opens the first choice of the list: Default with a `.upriv` opens; Default without one is the first run (`needs_setup`: Setup with Default first) while this device has no row, and `choice_failed` while it has rows to try; a row that answers opens, one that does not is `choice_failed` (it names the `choice` and the `reason`). On `choice_failed` the Gate shows the list while `data_folder_search` (a job) asks every folder of the list at the same time, and the first of the list that holds a valid data folder is opened for this run, a row's also where its ID finds it; the person may put another first and continue meanwhile, which stops the search. The list stays as it is, so the next launch starts from the top again. A search that finds none leaves the list with why each choice does not answer, and Check again on the first. A folder holding a `.upriv` that is not a folder answers as no data folder, and the search passes over it. So does a data folder that does not read: its `.upriv` and its `vaults/` must list and its `app_settings.toml` must read, and one of them missing is no failure, since the opening makes it. `inspect_data_folder_at` asks that once for each opening and each row's status: the row reads `unreadable` and holds Apply, `data_folder_apply` refuses it before it leaves the data folder in use, and the launch answers `choice_failed`. The list drops broken lines or sections (§3.2.4). Only a list that cannot be salvaged is quarantined, with a notice at the Gate and this device on Default.

**The one opened stays.** Core keeps the choice this run opened, where it was found, and the choices above it that were away (`paths/opened.rs`); every request and every resolve answers with it until Upriv closes, the person opens another, it is deleted, or it is lost. Two data folders hold different vaults, so the Gate says which one opened when it is not the one this device used last (`last_used`, one per device in the list file): a notice over the vault list (`useDataFolderNotices`, `VaultListDataFolderNotice`) names the one opened, why the first of the list was not, and the one used last, with a button that opens that one while it is in the list. A row's data folder found by its ID on another drive gets the notice too, with its path, once for each place: a copy of the folder has the same ID, so the person hears which one is open. While a choice above the one in use is away (`awaiting`), the Gate asks `data_folder_returned` every `DATA_FOLDER_RETURNED_POLL_MS` (60 s), which looks at each of them and answers one that is back (`choice`), once each, and whether others are still away (`waiting`); the notice offers it with a button. Upriv never changes to it by itself. That button, and **Use this time** followed by Apply, send `open`: the choice opens for this run, and the list keeps its order.

Case B (the data folder in use lost while Upriv runs) leaves the list as it is: the settings in memory reset, and the Gate resolves again, so it lands on `choice_failed` and the search as at launch (or on the first run when Default lost its `.upriv` and this device has no row). Vaults still open there cannot be saved. Core keeps the data folder in use (`data_folder_entered`, when a resolve finds one or an apply switches), and the resolve that finds it lost ends every session still open in it (`leave_lost_data_folder`), as after a crash: nothing written, keys wiped, mounts released; plain-text folders and their records stay. That happens before a phone's data folder root serves another tree. Each vault recovers once that data folder is back. Their names stay in core until a data folder is in use again: the `ended` of that resolve answer, of `data_folder_search`, and of `data_folder_apply` lists them, so the window shows them at once and the toast after the switch repeats them. The search and the Gate's apply also end a session an open inserted after that resolve; the search waits for a close or an open still running there before it switches. While a data folder is in use (the Data folder window), an apply ends nothing.

**The opening on screen** (`useDataFolderGate`, one flow on desktop and phones). Every way into a data folder starts an opening, with a number (`dataFolderEpoch`): the launch, an Apply that switched, Setup's Continue and its search, the notice's button, and a data folder lost or deleted.

| Step | What the person sees |
|------|----------------------|
| Continue (Setup) | One press: what it makes shows above the button (`dataFolderIntent` notes). A folder marked for deletion asks for a second press first, as Apply in the Data folder window does |
| The apply runs | The window, busy. A failure stays in it, and no cover shows |
| Core has another data folder in use | The window closes, and the cover (`OpeningCover`: the icon on the default theme's background) is up in that same render, before any new setting is read. On a phone, where a window shows over it, the settings wait for the window to close (`MODAL_CLOSE_MS`) |
| The settings load, then the vault list reads the vaults and the groups (`useDataFolderListing`) | The icon alone; only a screen reader hears Opening the data folder… |
| All answered | The cover fades, `OPENING_COVER_MIN_MS` (600 ms) after it came up at the earliest. Groups that do not load hold nothing. The toast of the change, the folder names that stayed, and the vaults that ended are said after it, in the new language, and so is every toast it held back |
| The resolve ends in Setup or `choice_failed` | The cover fades into the list |

Nothing of the one before reaches the new one: its rows and groups are cleared at once, its late answers are dropped, and so is a save asked for it that did not run yet. An opening that fails (the settings or the vaults do not load, or `OPERATION_LIMIT_MS` passed) goes back to the last data folder that opened whole, under the same cover, with `open` and an empty change, so the saved order stays and the next launch starts from the top again. It goes back once: with none to go back to, or when that one fails too, the list shows with `open_failed`, without a search, which would find the same folder. The data folder the environment sets, and a core that does not answer, have no list to choose from, so the reason and Retry show under the icon.

**Toasts and the cover** (`coverToasts`, used by every `useToast`). No toast shows over the cover. When it comes up, the toast on screen goes, and shows again after it only if it is a file notice, or was so new (under 1 s) that nobody read it: the one that says what brought the cover up. A toast that comes meanwhile waits. Once the cover is gone they show one at a time, the file notices last, each with its whole time.

**A drive that hangs** answers neither with data nor with an error, and nothing ends the thread that waits for it. So a slow drive that works is never cut short, the opening goes on, and after `OPENING_GIVE_UP_AFTER_MS` (30 s) a line under the icon says that the data folder is taking a long time to answer and that its disk may be slow or disconnected, with **Choose another data folder**. What each side does once it is pressed:

| Where | What happens |
|-------|--------------|
| The Gate | Calls `data_folder_give_up`, then shows the list with `open_failed`, with no way back to the one before and no search. With no list to choose from, the reason and Retry. `OPERATION_LIMIT_MS` makes the same call, then goes back as any failure does |
| Core | `data_folder_give_up` answers from memory `{ choice, ended }`: the choice that was opening (null for the environment's) and the vaults that ended with it, as after a lost drive. The thread that lets go of each may hang on its lock file there: only an unlock of that vault waits for it, never the opening of another data folder (`leave_behind`). Requests find no data folder, with no look at any disk, until another one opens |
| The calls that waited | Each call of the `Light` lane runs on a thread of its own (`calls.rs`, `run_call`). The one running answers `data_folder_unavailable` (`not_responding`) at once. So does a `data_folder_resolve` or `data_folder_apply` sent before and still in the lane, and it never starts (`run_opening`): it would hang on the same drive, with every later call behind it. The others in the lane run and find no data folder. A thread still stuck unwinds at its next step on a disk, changes nothing in memory (`keep`), and the locks it held count as free (`CallLock`) |
| The list | The row reads that it does not answer, from the folder checks' own threads (`folder_probe.rs`). An apply asks what the folder it opens holds within `FOLDER_SWITCH_CHECK_LIMIT`, so a drive that hangs fails it as a folder that does not answer, and the list's lock waits no longer than that |
| The phone | The root lets go of the tree. A resolve only binds it, with no look at its drive, so the wait is core's; an apply that still asks that drive (`checkSafRoot`) ends before it calls core (`phoneDataFolder.ts`) |

`data_folder_apply` saves the list's change and opens a folder: `open` when the request names one; otherwise the first of the list when the change put another one first, when the one in use left the list, or when none is in use; otherwise the one in use stays. A first choice that is away does not hold the change while a data folder is in use: the change is saved, that one stays open, and the answer names the first and why (`firstAway`). One that fails for another reason fails the apply, with nothing written. A data folder is made only for the choice the apply opens, in the folder the rule landed on (making that Upriv folder when it is still to make), never beside an entry named `.upriv` that is not a folder (`data_folder_unrecognized`, checked again before it writes anything), and never in a row that held one before and holds none; the apply takes back a data folder it made, with the Upriv folder it made, when it then fails. It needs every vault idle (`data_folder_switch_busy`). Deleting the row in use from the list asks first; Apply then opens the first of the list.

#### 3.5.4 Phone folders

A remote phone row may store a proposed address. Only a persisted grant on that phone gives access. The phone asks for confirmation before accepting a different pick. A local pick saves where the rule lands: the tree's address, or the document address of its Upriv folder inside it (`content://…/tree/<tree id>/document/<document id>`), reached through that tree's grant. Grants compare by tree, mounts by the whole address. Rust reaches the data folder at `/upriv-saf-root`, which an apply binds again to the folder the rule landed on (Kotlin `SafFs` op `rebind`, `host_fs::rebind_data_folder`), and every other mounted tree at `/upriv-saf-tree/<key>` (`key`: the first 16 bytes of SHA-256 of the trimmed tree URI, in hex), each through its own `SafTreeFs` bridge (`host_fs` tree table). A mount registers the bridge and does no I/O. At module start and after each save the UI asks core for the trees this device's rows name (`device_trees`), and Kotlin mounts them; an export field mounts the tree it holds. A tree nothing names is unmounted and its grant released. A tree that is not mounted, or whose bridge answers `unavailable`, is a folder failure, and the walk goes on. The bridge's `space` operation gives free space (unknown when the provider does not say). Other devices' groups are edited as text on a phone, but nothing copies into a phone: its rows must be picked, for their grants.

---

## 4. `upriv-core` module (Rust)

### 4.1 Crates

| Crate | Use |
|-------|-----|
| `serde`, `serde_json`, `toml` | Settings and RPC payloads |
| `zeroize` | Clear keys and passwords in memory |
| `argon2`, `hkdf`, `hmac`, `sha2` | Argon2id unlock (4 lanes, its `parallel` feature), key derivation, HMAC-SHA256 (the device ID, the clipboard's mark, the logical hash), digests; `hmac` and `sha2` wipe their states on drop (pinned in `dev/vendor/`) |
| `rayon` | The pool of min(4, cores) threads each Argon2id derive runs on (pinned in `dev/vendor/`) |
| `chacha20poly1305`, `aes-siv`, `rand` | Store AEAD (pinned in `dev/vendor/`) |
| `thiserror` | `UprivError` |
| `zip` | Store zip / backups |
| `sevenz-rust2` | Portable `.7z`, with `lzma-rust2`, its own AES, and the same `sha2` (pinned in `dev/vendor/`) |
| `uuid`, `base64`, `unicode-normalization` | File ids, wire bytes, names |

### 4.2 Modules

```
upriv-core/src/
├── settings/        # app_settings.toml, vaults/*/vault_settings.toml, vault groups, edit policy, list saves
├── device.rs        # this device's ID and system
├── folder_list/     # per-device lists: model, path rules, chains, data folder list, layouts
├── folder_probe.rs  # time-limited folder checks and statuses
├── held_folder.rs   # a folder held open, told apart from any other that takes its path
├── renames.rs       # renames that a power cut does not undo, and the wait for a file in use
├── logging/         # Logger / log_event → `.upriv/logs/`
├── vault/           # list, create, open/close, fs, export, import, backup, rename, delete,
│   │                #   rebuild, unlocked folder attach, data folder apply/search, folder status
│   ├── password_change.rs, kdf_change.rs, header_commit.rs, closed_store.rs
│   │                # the two changes, their four-write commit, the closed-vault unlock
│   ├── key_pass.rs  # the pass after an open (key copies, sizes); Info's key status
│   ├── release.rs   # what an open vault lets go of, by the Overwriting setting
│   ├── erase.rs     # the delete engine: Delete vault, backups, rotation, what waits
│   ├── positions.rs # store/positions.json
│   ├── lost_writes.rs # what a session wrote and finds gone before a seal
│   ├── plain/       # plain_text folder open/close, sync, and wipe, plain-text records
│   └── seven_zip*   # in-process .7z via sevenz-rust2
├── session/         # open session keyring in RAM, unlock throttle, jobs and their steps,
│                    #   the sessions core ends by itself (ended.rs)
├── clipboard.rs     # the sensitive clipboard: the bridge each host sets, each open vault's last copy
├── store/           # header keyring, index, blobs with key copies and records, the unlock rule, the pass
├── paths/           # DataFolder, launch resolution of the data folder, reserved paths
├── mount/           # FUSE host (Linux), WinFsp (Windows) and who may open its files
├── runtime_state.rs # .upriv/state.json open sessions and plain-text records
├── sys_memory.rs    # the free RAM the system reports (Argon2id's check, the in-RAM .7z)
├── windows_security.rs # Windows: the account Upriv runs as, descriptors from SDDL
└── host_fs.rs       # filesystem access, incl. Android storage-access trees, owner-only folders
```

### 4.3 Public interface (Rust)

Free functions over a `DataFolder`, re-exported from `upriv_core::` — for example `list_vaults(&root)`, `create_vault(…)`, `open_vault(&root, id, password)`, `close_vault(&root, id)`, `fs_*`, `export_store_zip(…)`, `import_store(…)`, `change_vault_password(…)`, `finish_password_change(…)`, `change_vault_kdf(…)`, `delete_vault(…)`. An open vault is an `OpenSession` (the header, its keyring with each key's layer keys, and the decrypted index) held in `session/` until close.

Exposed to desktop via `upriv-daemon` stdio JSON-RPC and to mobile via the `upriv-ffi` UniFFI library; both call the same `upriv-rpc` handlers. See `ARCHITECTURE.md` §2.3.

---

## 5. Portable `.7z` (`sevenz-rust2` in `upriv-core`)

### 5.1 In process

- Pack and unpack with the `sevenz-rust2` crate inside `upriv-core`. Do not bundle or spawn `7zz`.
- Close does not create a `.7z`. Export is a separate action.
- Export streams: a worker thread decrypts the files from `store/` in archive order, one 256 KiB chunk at a time, into a queue of eight chunks that the encoder reads. With no compression or one LZMA2 worker, plaintext in RAM does not grow with the size of a file. The archive reaches its file through a 1 MiB buffer.
- Files are grouped into 7z blocks. A block closes before the file that would take it past 64 MiB, so a larger file gets a block of its own; with several LZMA2 workers a block also holds at least one chunk (the LZMA2 window) per worker. The archive has one random AES salt, and each block, and the encrypted header, its own random IV. The key takes 2^24 SHA-256 rounds, the most 7-Zip reads, and every guess at the password pays them. Every block shares the salt, so the export derives the key once, 7-Zip once per archive (it keeps the key it derived), and Upriv's import once per worker.
- The RAM check runs once the index is unlocked, before any file is decrypted or the archive is created: the decrypt queue, the write buffer, the archive header (a fixed part per member plus its name), and the coder. A copy-only archive has no coder cost. One LZMA2 worker streams with one encoder (window, match finder, coder state, as `lzma-rust2` 0.26 allocates them). Several workers each keep an encoder and share a queue that takes a whole block of plaintext ahead of them, so the largest block counts twice. LZMA2 gets as many workers as fit in free RAM (at most 8), and one when no more fit; export fails with `InsufficientRamExport` when even one does not. The workers and that check read free RAM once, so a refused export could not have run on fewer workers.
- Export progress counts the logical bytes the encoder has taken (`job_status`).
- Every file goes in. A file whose data is missing or damaged keeps its readable chunks, with zeros of the same length for the rest, so its size and place stay; `vault_export` names it in `unreadable` (UI paths), and the toast lists it (`vaultExportToast`). The log counts them (`vault_export_kept_unreadable`) without names.
- Import plans the whole archive from its header before a vault exists (`plan_import`): a member outside the package's vault folder, or sizes whose total passes 2^64 bytes, refuse it with nothing made. An anti-item, a "delete this" mark with no data, is passed over. A block that holds no file to keep is not decoded, and its packed bytes count as done. Each member is held to the size it declares (below), so what the import asks and the room it needs are settled before anything is made, whatever the archive unpacks to (`ready_to_unpack`, `vault/archive_import.rs`, the same for a `.zip` of files), in this order:
  1. The files that cannot go in: one larger than a vault takes (`too_large`; The room, below); in a `.zip` also one locked with a zip password (`locked`), packed in a way Upriv does not read (`unsupported`), or whose entry does not read (`damaged`). They are `import_blocked`'s question (below), each by its path from the vault's top as the archive names it, and Import without them runs it again with `leaveOut`. `whole` is set when no file would be left.
  2. The room for the rest, as a folder import's (`import_space_short`, with `details.needed` and `details.available`).
  3. An archive that unpacks to far more than its size: more than 500,000 files, or more than 1 GB that is also more than 64 times the archive's size. `import_unpacks_large` (`details.packed`, `details.bytes`, `details.files`) shows in the same window with the three numbers, Cancel, and **Import anyway**, which runs it again with `allowLarge`. A folder of logs compresses that far, and so does a file made to fill a drive.

  Each run carries every answer so far. The password test asks nothing and checks the room alone.
- Workers decode the blocks that hold a file to keep, each taking the next block with a streaming decoder on its own thread (never `lzma-rust2`'s multithreaded reader) and a source of its own: the archive's file opened again for that worker, through a 1 MiB buffer. Members are decoded in RAM and written into `store/` through the logical file API, as the folder import writes them, and the index seals in the same waves. Never extract a decrypted tree into an unlocked folder or OS temp.
- Free RAM, read once before the vault exists, sets how many workers run, up to `import_slots()`: each holds the largest decoder of the blocks to decode (the LZMA or LZMA2 window and state its coders' properties declare) and 64 MiB beside it, and no decoder may declare more than its worker's share. Reading the header takes 64 MiB free, and the header may declare no more than the rest. When not even one worker fits, or the system does not say how much RAM is free, the import is refused with `insufficient_ram_import` (`details.needed`, `details.available`) and nothing is made. The calling thread is always a worker, and the import goes on with fewer, down to that one, when another thread does not start or the file does not open again as the same file (the same device and inode where the system gives them, and the same length and modification time); nothing asks the person.
- A member holds exactly the size its entry declares: one that ends sooner or holds more is damaged, and the file it was writing is not kept. The members of a block unpack one after the other, so a block that fails costs its files from the one being read on, and a block that does not start costs all of them (`Decode::leave_out`): they are left out as `damaged`, or `unsupported` for a method Upriv does not read, and named in the answer's `unreadable`, as a folder import names them (below), with no second try, since damage does not pass. The other blocks go in. A carried layout that fails leaves the default one. An archive none of whose files with data reads answers `import_archive_invalid`, and its vault goes. Only a wrong password, too little RAM, a failure of the archive's own file or of a write into the vault, and a stop end the import early: they halt every worker, so no later block is read. Empty files are made once every block is in.
- An encrypted header that decodes and reads proves the password, and one that does not answers `wrong_password`; then data that fails is damage. With the header in the clear, only an encrypted member read whole to its checksum proves the password, and data that fails is told by the one the password test reads, read again (`password_opens`): when it passes the data is damaged, and when it fails the password is wrong (`wrong_password`), and with no file in, no vault is left. An archive with no encrypted member opens with any password, as in 7-Zip, and with none, so its data that fails is damage. An empty password is wrong as soon as the header shows anything encrypted, before a key is derived. How many workers ran changes neither answer. A header whose own checksum fails is damaged (`import_archive_invalid`). A read of the archive's file that fails is an `io_error`, whatever the decoder makes of it.
- The package: an outer folder named like the archive file (`My notes-sevenzip/`), holding the vault folder named after the vault's id (`my-notes/`). Vault files sit directly in the vault folder, including a user `vault_settings.toml`. Import also accepts a re-packed single-folder package (`my-notes/` with optional `.upriv-meta/`) or an ordinary `.7z` of loose files and folders (`vaultName: None`). An archive with no vault content is refused. Every path takes the names an import gives (Names, below; a `..` part becomes `_`, so no path leaves the vault), and Upriv's own names inside vault files (the seed, `.upriv-workspace.json`) take a number. `.upriv-meta/` and a plain-text folder's markers inside vault files are skipped. The password test answers the vault's name (`vaultName`) for a package.
- `.upriv-meta/` inside the package folder, beside the vault folder, carries the settings and `.upriv-workspace.json` (the file manager workspace, under its name in the vault), each only when its export toggle is on (both start on), with a `README.md` while either is there. The settings are `vault_settings.toml` and, just before it, `export.json`, the unlock effort of the vault's header (`{"format_version":1,"unlock_effort":{"memory_mib":<n>,"passes":<n>}}`); one that does not read, a `format_version` other than 1, or an effort out of range names none, and the wizard keeps its default. It is the archive's first block, with its own IV. The password test (`vault_import_probe`) checks that the files fit on the drive, then decodes at most one block, up to one member, and checks every member it passes against its checksum. A block decodes from its start, so a member costs what its block holds up to its end: the test reads the carried `vault_settings.toml` to its end when that costs no more than 16 MiB, so its settings come back, with the effort of the `export.json` it passes on the way. An encrypted header has proved the password, so without settings in reach the test reads nothing more. With the header in the clear it first reads, to its end whatever its size, the encrypted member with a checksum that costs least to reach, or the carried `vault_settings.toml` when that is one; settings in a clear block are read for their fields alone. A member in the clear or with no checksum proves nothing, so an archive none of whose encrypted members has one passes the test with any password, as it does in 7-Zip, and so does one with nothing encrypted. Import keeps `.upriv-workspace.json` when `keepWorkspace` asks for it and sinks the rest of the folder. Any of it may be missing; a `vault_settings.toml` that is damaged or cannot be parsed counts as missing.
- In the create wizard a `.7z` shows a switch for the layout and one for the settings, both on, because its contents are unknown before it opens. It is tried with no password as soon as it is chosen (`useCreateVaultWizard`), so one with nothing encrypted fills the wizard at once. For one with a password, while the settings switch is on and the password test has not passed, `createVaultSettingsLocked` locks the input fields a file can fill (name, and every setting but the group), with a notice to test the password and come back. Steps and sections stay open, the group fields stay usable, and Next walks past the locked name. The test fills those fields, and they can still be edited. Turning the switch off takes the file's values back out, and so does choosing another file (`revertCarriedVaultSettings`), keeping any edit made since. A test that cannot tell whether the password opens the file says why under the password (`archiveTestErrorMessage`, kept as `archivePasswordTestError` until the password changes), and Next waits: the room the files need and the room the drive has (`import_space_short`), the memory a worker needs and what is free (`insufficient_ram_import`), a file it refuses (`import_archive_invalid`: damaged, or holding what a vault cannot keep), a file it cannot read (`import_archive_not_found`, `io_error`), or what the app's error map says of anything else. A lost data folder goes to the Gate instead, and a stop marks nothing.
- Individual vault and backup exports omit device folder lists. Whole data folder copies retain device settings.
- The Password step of a `.7z` that opened with no password asks only for the vault's, as any new vault's does (`createVaultImportNeedsArchivePassword`). For one that did not, it asks for the `.7z`'s password (`archivePassword`) and its test (**Test password**, or Enter in that field; once it passed, Enter goes on; a refused password, or why the test could not tell, shows under the field as soon as the test ends), then for the vault's (`vaultPasswordChoice`): **Same as the .7z**, the default, with nothing more to type, or **A new password**, whose password and confirm fields sit in that option. The wizard hands both to the list (`CreateVaultPasswords`, kept out of render state): `vault_import_7z` opens the file with `archivePassword`, absent when it has none, and seals the new vault with `password`. A new source, file, or Extract clears the `.7z`'s password, its test, and the choice (`CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED`).
- The same import option looks into a `.zip`, a folder, or a backup as soon as it is chosen (`vault_import_probe`), and says at the Source step whether it holds a vault.
  - **What is a vault** is one rule over the names alone, for a `.zip` and a folder (`vault/found_vault.rs`): a `store/` that holds any one of `header/vault.header`, `header/vault.header.copy`, `index/root.idx.enc`, and `index/root.idx.enc.copy`, with at most three folders above it, a chosen folder counting as the first: the vault's own, an export's, and the one a system adds when it extracts an archive. So an export, a backup, either of them unzipped, a vault's folder in a data folder, and a `store/` alone each come in as the vault. Two things are looked for before it: a plain-text export (`PLAIN_ZIP_COMMENT`, or a `.upriv-meta/` with no `upriv-backup.json` beside its vault folder), whose documents may hold a vault, and a data folder (a `.upriv`, or a folder that holds one). Backups, their exports, and rotation take only the layout Upriv writes (`StoreEnvelope`).
  - **The look into a folder** (`look_into`, `vault/folder_vault.rs`) opens no file: it reads the names of at most 200 folders, breadth first, asks a `store/` for those four files and lists it only when it holds none of them, and passes over links and folders it cannot list. It is a job, which another choice or a closed window stops. A folder it cannot look into goes in as files, whose own walk names what does not read.
  - **The answer** is `kind` (`store`, `files_zip`, `seven_zip`, `folder`), `settings`, `settingsTooNew`, `kdf` (`{ memoryMib, passes }`: for a vault, the effort its header names in the clear; for a plain-text zip or a `.7z`, the one its `.upriv-meta/export.json` names), `vaultName` (the name those settings hold, or else the vault's folder; `null` for a `store/` with no folder around it and for documents), `carriesWorkspace`, `backupCount`, `otherItems`, and `note`. `otherItems` counts the files and folders chosen with a vault that are not its own: above zero, the Source step shows **Import only the vault**, on; off, everything goes in as ordinary files, the fields the vault's settings filled go back, and the wizard asks for a new password. `note` says why files that hold a vault go in as files, and the Source step tells how to bring the vault in: `several_vaults`, `data_folder`, or `vault_in_7z` (a `.7z` is read as files alone; extracted, its folder is a vault). Settings that cannot be parsed count as missing (`import_settings_unreadable` in the log).
  - **A vault is copied as it is** (`vault_import_store`, `vault/import.rs`) and keeps its password, from a `.zip`, a folder, or a backup's locator (`VaultSource`). The copy takes the vault's own files alone (`is_store_file`: those four, `positions.json`, and `data/`) and the backups in the `upriv-backups/` beside its folder; it passes over everything else, `unclaimed/` and `erasing/` included. Before the new vault's folder exists it refuses a header a newer Upriv wrote, files that do not fit on the drive, as one file or together, and in a `.zip` a path that leaves the vault's folder, a file of the vault there twice, or a vault that unpacks to more than 8 times the archive's size (`ZIP_EXPAND_FACTOR`: ciphertext barely compresses, so no question is needed). A vault of the data folder in use is held closed while it is copied, by its exclusive mark alone: the copy takes the registry's lock, and a rename that holds that one waits for the vault folder's. After that a problem costs only what it touches: a damaged part of `data/` comes in as far as it reads, with zeros for what a bad sector holds (`GapReader`, §7.1), is counted (`partsDamaged`), and joins `changed_blobs` (§2 open, step 11), so the first unlock and the check after it mark the file it belongs to; a backup that does not come in is left out and counted (`backupsLeftOut`); a header or an index that did not survive is what the rebuild is for (§7.4). The ready toast gives both counts. Only a failure of what was chosen as a whole (`import_source_gone`, `io_error`), a failed write, or a stop ends the copy, which then leaves no vault. The new files go to the disk in groups of up to 256 or 64 MiB (`vault/new_files.rs`): each is flushed on its own, up to 128 at the same time, so the drive answers many with one flush of its cache, and once every file is in, their folders go the same way. On Linux each file starts going to the disk without a wait once it is copied, so a hard disk gets them in order, and on FAT and exFAT, where a flush writes the entry of one file after another, one `syncfs` goes before each group; a stop does not wait for that call.
  - **Any other `.zip`** streams its readable files into a new `store/` (`vault/files_zip.rs`): a plain-text export, whose package's vault folder is the vault's top folder (two-folder, or single-folder re-packed), or ordinary documents, which lose one shared top folder and carry no settings. It asks and checks the room as a `.7z` does (`ready_to_unpack`, above). An entry holds exactly the size it declares: one that does not, or whose data fails once the copy began, is left out as `damaged` and named in `unreadable`, and the copy goes on; a damaged layout leaves the default one. A `.zip` none of whose files reads answers `import_archive_invalid` and leaves no vault; a read of the zip's own file that fails is an `io_error`, whatever the zip reader makes of it. Files are sealed in waves, so a crash keeps the last finished wave in `store/`.
  - **Links:** a symlink inside a `.zip` or a folder is not stored and not followed, and the rest goes in. A symlink chosen as the source path is refused.

- Every import of files and folders follows one rule, built for reliability and speed: it never pauses to ask, opens no file before its copy, and never redoes work (`vault/os_import.rs`). It covers a new vault from a file or folder (`vault_import_os_path`, and a phone's picked folder), the import into a closed vault (`vault_import_into`, below), and the file manager's import into an open vault (§9.5). A `.7z` and a `.zip` of files keep to it with what their own list of files says (above): what cannot go in is asked about before a vault exists, and a file that fails after that is left out and named. Nothing of an archive is tried a second time, since damage does not pass.
  - **The walk** lists names, kinds, and sizes before any create or unlock and reads no content (`plan_os_path` for a new vault, `plan_os_items` for what was chosen into a closed one). Each name is read as it is, also one Windows would cut (exact paths, §3.5.1). It notes every item that cannot be imported and goes on: no permission, gone while read, unreadable, a socket, pipe, or device, or a chosen item that is a link (links inside the folder are skipped, never followed, and counted in `import_symlinks_skipped`). An import takes a file's content and nothing beside it: on Windows its alternate data streams, such as the mark of a file that was downloaded, stay out and are not counted. A folder that cannot be listed is one item.
  - **Names.** No item is refused for its name. Every import (a folder or file, a `.zip` of documents, a `.7z`, a plain-text `.zip`, the import into a closed vault, the file manager's batch, a phone's picked folder) gives each file and folder a name every system holds (`store/portable.rs` `portable_name`; shared `portableName` mirrors it, and both test `portable-name-cases.json`): `\ / : * ? " < > |` and control characters become `_`; trailing spaces and dots go; a Windows device name (`CON`, `aux.txt`, `COM1`) takes `_` after its first part (`aux_.txt`); a name over 255 bytes of UTF-8 is cut between characters, keeping an extension of at most 32 bytes; a part of an OS name that is not Unicode becomes `_`; a name nothing is left of is `_`. The names are decided before anything is written (`vault/import_names.rs`): a file whose name is taken in its folder takes the next free number (`photo_2.jpg`), a folder joins the folder of its name (or takes a number when a file holds it), and Upriv's own names (the seed at the top, `.upriv-workspace.json`) count as taken. `.upriv-meta/` and a plain-text folder's markers are skipped. The answer counts the folders and files whose own name changed (`renamed`), the toast says so, and the log writes `import_renamed` (`count`).
  - **The room** comes next, before anything is written (`ready_to_copy`). Every vault lives on the data folder's drive, so a file larger than that drive holds as one file (`file_size_limit`; FAT32 stops at 4 GiB) joins the walk's items as `too_large`, as one above about 400 GB does on any drive, since its entry would not fit in a recovery record (`LARGEST_RECORDED_FILE`), and a total that does not fit refuses the import with `import_space_short` (`details.needed`, `details.available`), with nothing made and nothing unlocked. The bytes a file takes in the vault come from `stored_bytes`, beside the layout's constants: its key copy, each chunk's nonce and tag, its recovery record, and its index entry. A drive that does not report its free space or its limit is not checked for it. A walk the app runs (the file manager's batch, a phone's picked folder) asks the same through `import_room` (`bytes`, `files`, `largest`), which answers `limit` when the largest file is above what a vault there takes, so the files above it join the question, and `import_space_short` when the files do not fit.
  - **The question.** With any item noted, the answer is `import_blocked` with `details.count` (every item), `details.items` (the first `IMPORT_BLOCKED_LIST_MAX`, 1,000, in path order, each `path` from the chosen item, its own name first, and `reason`), and `details.whole` (every chosen item is itself one). The log keeps only the code (`rpc_error code=import_blocked`), never a path. The list shows in its own window (`ImportBlockedModal`), with a line counting the items it does not name, and two choices: Cancel, which makes nothing, or Import without them, which runs the import again with `leaveOut` (`BlockedItems::LeaveOut`): what can be imported goes in, a folder that cannot be listed is not made as an empty one, and the answer counts what was left out (`leftOut`, logged as `import_left_out` with the count only), which the toast that says the vault is ready names. When `whole` is set only Close is offered, since nothing would be left. A new vault's row stays, as creating, while the window is open; Cancel or Close takes it away, and Import without them runs on it. The password stays in RAM for that retry only while the window is open; a phone's picked folder keeps its listing and grant for it too.
  - **The copy** makes the folders first, on one thread, in the order the walk found them; then `import_slots()` workers (1 to 4 on a desktop by its cores, 1 to 2 on a phone) each take the next file and stream it, so several files are read, encrypted, and written at once. Each nonempty file gets its first recovery record on the same handle that wrote its chunks, then waits in the import's line (`vault/import_line.rs`), which one thread puts in the vault group by group: a flush of that handle for each file, up to 128 at the same time (`vault/new_files.rs`), then each shard directory once and, for a newly encountered shard, its parent, and only then the index names the group. A drive tells that a hundred files are on it in about the time it takes for one. The line holds up to 128 files, the ones being flushed too, or 64 MiB of ciphertext that waits, and the workers wait while it is full. A group costs a drive about the same however many files it has, so one goes once the line is full, once the import writes no more, or after 1 s (`GATHER`). An archive's files go through a line too, and so do the file manager's, whose calls into one open vault share one (`CallLine`, §9.5). The unlock that opens a session makes `data/` when the store lost it, and a native Linux session holds it open from then. An import holds its shard open, checks the mount IDs through `/proc/self/fdinfo`, creates the blob relative to the held shard through `/proc/self/fd`, and verifies device, inode, link count and length before publication. Unavailable handles or mount information fail the write. A missing or replaced new blob fails the import. A destination failure takes precedence over a concurrent Stop (`Job::import_write`); a session that a close took from under the import is not one, so a stop that came with that close stays the import's answer. Before settling a new or closed vault import, core checks the identity of the vault directory and leaves a changed destination alone. The index seals in paced waves under the vault's lock (§9.5, Imports into an open vault).
  - **A file that cannot be read once its copy began** (no permission, gone, a read that fails) is left out, and the copy goes on. Once every other file is in, each such file is tried once more, one at a time, which catches a file another program held for a moment; one that fails again is named in the answer's `unreadable`: `count`, every file left out, and `items`, the end window's lines. The person's stop names the files already left out and does not try them again; the files it kept out are counted in the answer's `notReached`, never named. The highest folder none of whose files got in is one line, with `files`, how many it held, and the reason most of them failed with; every other file left out is its own line; the lines are sorted by path and cut to 1,000. The end window (`ImportBlockedModal` with only Close) lists them, with a line counting the files the shown lines do not cover, and the toast counts them. Nothing of a file left out was written: a file is in the vault whole or not at all, and no file is tried more than twice.
  - **A file that changes while it is read.** Another program may write to a file while its copy reads it, so the copy may hold parts of two versions. Its size and date are read on the open handle before the copy and after it (`SourceStamp`); a file whose size or date moved goes in all the same and is counted in the answer's `changed`. The toast says how many and to import again what was in use, and the log writes `import_changed` (`count`). No name is told anywhere, and a source that reports no date (some storage-access providers) is not counted. An archive's files never count: the archive is one file, read whole.
  - **When the problem is not one file,** the import ends the way Stop does, then answers the error: a write into the vault that fails (its own error, never a file to leave out), or, in an import that makes a vault, the chosen item no longer answering (`import_source_gone`; core looks at the chosen item once for each file that fails as gone or unreadable, opening nothing, and a storage-access bridge that does not answer counts too). What got in stays, sealed. Among several items chosen into a closed vault, one that no longer answers keeps only its own files out, with no more of them tried, and the end window names it.
  - **A phone's picked folder** of a new vault follows the same rule from the app (`contentTreePlan.ts`): its listing makes every folder, those with no files too, and a folder that cannot be listed is one line of what was left out; it asks each folder once for its documents' names, kinds, and sizes, and a document whose provider gives no size counts as none in the room check; nothing is opened ahead, since opening a cloud document may download it; a document that cannot be read is left out and tried once more after the rest; and the folder no longer answering its grant check (`checkTree`) ends it as `import_source_gone`.
- A vault is never offered before it is whole. A create, and an import that copies a vault (`vault_import_store`), puts a mark in the new folder (`.upriv-creating`), flushed with the folder's name, then records the new vault in `.upriv/state.json` (`unfinished_creates`), all before it writes the vault's `store/`, and drops both once the vault is complete. It holds the vault's lock meanwhile, so another Upriv on that data folder does not take it for one a crash cut off. A folder that holds nothing, or nothing but that mark, holds no id back: the next create takes it, and the sweep removes a recorded one. Anything else in it keeps the id taken; after a crash, `vault_unfinished_sweep` deletes a confirmed incomplete vault with nothing to keep, overwriting every key copy first. The list drops the returned rows (`removedVaults`) and a toast names them. Once persistence has committed the store, the sweep keeps the vault. It checks the recorded external saves at their final names for a readable backup of that vault. If publication cannot be confirmed, the sweep returns the affected vault ids (`unconfirmedBackups`). Desktop and mobile ask the person to check the backup list before deleting the original archive. This check reads backup metadata and does not verify every file inside the backup. An import that fills a new vault (a folder, files, a `.7z`, a plain-text `.zip`, a phone's picked folder) marks it `[importing]` in its `vault_settings.toml` instead, from the create on, and drops the mark once every file is in. A failure after files got in seals them and closes the vault with its mark (`ImportEnd::Failed`; a phone's import closes with `vault_close` reason `import_failed`), and a quit or a crash leaves the mark too, so the vault is in recovery for the person to keep or delete (§7.1): whatever ended an import during a quit (Close now, an OS shutdown), the import leaves its vault as it is, and the quit's close seals what the session holds. The person's Stop keeps the files that got in and closes the vault as it is (`stopped`), `unreadable` names the files the copy had already failed to read, and `notReached` counts the files it kept out. Its toast says how many files did not get in, and the end window, when a read had failed, is its stopped version (`importBlockedCopy`). A Stop before any file got in deletes the vault and the answer is `stopped` with `removed`, still naming those files. A failure before any file got in deletes the vault. Only an import whose own session shows no file deletes its vault: one whose session a close took leaves it with its mark, since nothing then proves it empty. While a create or a copy runs, the row's `session` is `creating`; while an import's session holds the vault (one that made it, from its unlock on, or an import into a vault as it is), or a marked vault is held, it is `importing`; neither is ever `open`. Both hold for work a reload of the window left running in core: the desktop list reads the rows again every 5 s while such a row has no work of this window, and a phone's core lives in the app, so no import outlives its screen. A create that imports reads Creating…, then Importing…: its job reports the step `importing` once its vault is made (`fill_new_vault`), and a phone's picked folder, which streams from the app, marks its vault once it is made (`setContentImportFilling`). An unlock is refused at once (`vault_import_unfinished`), before any lock, while one runs and for a cut-off create or copy, so it never waits behind that work.
- **Import into a closed vault** (`vault_import_into`, `vault/import_into.rs`, `JobKind::VaultImport`): More options → Import, which opens the Import into vault window (a failure keeps it open with why, the chosen items, and the password, as the Export window's does; it waits out of sight, with what it holds, while the question about items that cannot be imported shows, and comes back once that is answered), while the vault is closed (`action.import_into`, gate `vault_closed`), on desktop and phone. The window takes several files and folders at once, each in its list with its kind, name, place, and a button that takes it off (`ChosenItems.tsx` on both apps, over shared `domain/chosen-items`; Overwrite files lists its originals the same way). An item chosen twice is in the list once; a file chosen along with the folder that holds it is two items, so it goes in twice. Params `{ id, password, items: [{ path, name? }], leaveOut, backup, job }`; the password is a `SecretString`, in RAM only. It walks every item under the rule above before any unlock, as one question and one room check, so a blocked import costs no unlock and touches nothing in the vault, and a wrong password shows after the blocked list. It then unlocks under the full unlock rule as an import's session (`OpenKind::Ingest`): no unlocked folder of either kind, so a plain-text vault fills none, the person's unlock is refused meanwhile (`vault_import_unfinished`), and a wrong password counts for the unlock throttle. Each item lands in the vault's top folder, beside its `README.md`, under its own name or the next free one (`unique_file_name`, `unique_folder_name`: `photo_2.jpg`, `Photos_2`), so nothing there, and no other chosen item, is merged into or replaced. `name` is the item's name when `path` does not end in it (a phone's picked folder or file, mounted at `/upriv-saf-tree/<key>`, sends its picker's name); it is made portable as any other name. `backup` is the window's Back up when it ends: on, the close writes a backup as any close does, rotated by the vault's settings, also when its backups are off (`CloseBackup::Always`); off, it writes none (`CloseBackup::Never`). The window starts the switch from the vault's `[backup] enabled`, read when it opens. The answer is `{ names, imported, leftOut, renamed, changed, unreadable, notReached, stopped, close, storageReset? }`, `names` with the name each item that is there took, and `close` as `vault_close` answers it. Stop and fatal errors seal what got in and close the vault without a backup. Normal completion remains eligible even with reported unreadable files. Before the seal, the folders of each item none of whose files got in are taken out, so a Stop before any file got in leaves the vault as it was; a failure then answers its error, and a seal that fails lets the session go as a crash would. A quit's stop leaves the close to the quit's close of every vault. The vault never takes an `[importing]` mark, so a crash is an unclean close, and the next unlock sets aside, named, what the last seal missed. It runs on the pack lane (`lane_of`, `Lane::Pack`) with `NO_DEADLINE_MS`, beside the import that creates a vault. The list owns the job (`useImportIntoJob`); while it runs the row reads Importing… with Stop, and the vault is never treated as open (no file manager, unlocked folder, auto-close, Close, or Lock). The service reads `vault_close_phase` meanwhile (`waitForClose`), so the Backups window shows the close's zip with its bar, and its Stop there is `vault_close_hurry`.

### 5.1b Exports with no encryption: plain-text `.zip`, and `.7z` with no password

- `vault_export` with `format: "plain_zip"` runs `export_plain_zip` (`vault/plain_zip.rs`): the same closed-vault hold, password check, and unlock limit as `.7z`, the same `.upriv-meta/`, the same two-folder package (both folders are written first, so an empty vault is still one, and the comment `PLAIN_ZIP_COMMENT` tells import the vault folder is the vault's top folder), and no RAM check, because each file is decrypted one chunk at a time straight into a Stored zip. Progress counts the logical bytes written. A file whose data is missing or damaged goes in with zeros in those parts and is named in `unreadable`, as in §5.1.
- `vault_export` with `format: "seven_zip"` and `archiveUnencrypted: true` runs the `.7z` export of §5.1 with no password of its own: no AES coder, a readable header, and an archive buffer that wipes itself. The vault password is still required. Everything below holds for both files.
- The file is owner-only on Linux and macOS. On Windows it takes the rights of the folder the person chose (§2.8). The zip is named `{display_name}-plain-text.zip`, holding `{display_name}-plain-text/{vault_id}/` with the files inside; the `.7z` keeps the name of every `.7z`.
- On Android, both readable formats accept any writable folder the picker grants outside Upriv data. A stop or failure attempts to remove the verified partial immediately. If removal cannot be confirmed, the app asks the person to check the folder and delete the incomplete file. The format warning explains how to do this after a crash. These exports leave no startup cleanup record. The live job holds the file identity in memory and reports `plain_export_cleanup_failed` even when stopped.
- On desktop, before its first byte, `.upriv/state.json` records the `.upriv-part` (`unfinished_files`: what wrote it, the device, path, job, and the `content://` tree on a phone). A stop or a failure answers at once: the file is overwritten with one pass of random bytes and removed on a thread of its own (`wipe_partial_behind`), and its record goes once the file is gone. A normal quit's `app_shutdown` waits for that wipe before it answers, as it waits for a close already running, and the desktop core waits again before it exits; Close now does not wait, and what the wipe has not reached keeps its record for the next launch. A panic in the export clears the file the same way. Both exports require a device ID and durable file and parent identity (`plain_export_recovery_unavailable` otherwise). After a crash, the vault list calls `vault_unfinished_sweep` once per data folder. It wipes verified readable partials belonging to inactive jobs on this device. Files without durable proof, including interrupted encrypted exports on storage-access trees, stay untouched. The reply flags `needsReview` for manual inspection without exposing paths or remounting trees, once: that record goes with it, and the file stays. A file that cannot be reached keeps its record for the next launch.
- Queue native ciphertext partial removals separately from plaintext wipes. Reserve each path before enqueueing and keep the recovery record until removal succeeds. Android keeps the picked tree mounted until all its removals finish. The data folder cannot rebind while cleanup needs it. A SAF identity without durable parent evidence cannot prove ownership after restart. Normal shutdown waits for both queues.
- A successful export logs `vault_exported_plain_text` (`id`; no name or path).

### 5.2 What not to run

Do not shell out to 7-Zip. These commands are not the implementation (they put the password on `argv` and extract plaintext onto disk):

| Do not run | Why |
|---|---|
| `7zz t -p{pass}` | Password appears in the process list |
| `7zz x -p{pass} -o{folder}` | Writes a decrypted tree on disk |
| `7zz a -p{pass} … <unlocked folder>/*` | Reads a decrypted tree and puts the password on `argv` |

### 5.3 Password

- The archive password stays in process memory and is passed to `sevenz-rust2`. It is not an argument of a child process.
- The vendored `sevenz-rust2` carries a local patch (`dev/vendor/MANIFEST.txt`): every copy of the password it keeps (the writer keeps one for each block's coder) is wiped when dropped, and so are the AES key schedule and the SHA-256 state of the key derivation (the `zeroize` features of `aes` and `sha2`). It keeps the last key a thread derived, so the blocks that share the archive's salt derive it once; that key, and the fingerprint of the password it came from, are wiped as each `.7z` job and each import worker ends (`clear_aes_key_cache`, `AesKeyWipe`), when a thread derives another key, or when the thread ends.
- `sevenz-rust2` and `lzma-rust2` keep their own working buffers of plaintext and free them without a wipe. Upriv's decrypted chunks are wiped when the encoder has read them.
- `lzma-rust2` is built without its `optimization` feature, so it compiles with `forbid(unsafe_code)`: no inline assembly in the range decoder that reads an archive, and no unchecked indexing in the LZ code.
- A wrong password fails the probe before a new vault is kept.

### 5.4 Parameters

`[seven_zip]` in `vaults/<id>/vault_settings.toml`, used by the next `.7z` export:

| Field | Default | Set by |
|-------|---------|--------|
| `encrypt_file_names` | `true` | Vault settings and the Export window |
| `compression` | **`none`** (`low` / `medium` / `high` = LZMA2 level 1 / 5 / 9) | Vault settings and the Export window |

---

## 6. Session

### 6.1 `OpenSession` (RAM)

`session::OpenSession` holds the vault's header, the keyring of its top block (each key's content, index, and record keys), and the decrypted index while the vault is open. A read picks each chunk's key by the id its index entry names; a write uses the write key. It derives `Zeroize`, and the keys are cleared when the session is dropped at close.

### 6.2 Close

Lock flushes the open session with the keys already in RAM.

| | open | close | reboot |
|--|------|-------|--------|
| session | ask for the password; keep session keys in RAM | use those keys; no prompt | keys are gone; ask again |

The password string stays in the app after a successful unlock, until lock or quit. It is not written to settings or to disk.

---

## 7. Recovery

### 7.1 Detection

An **unclean close** (A) leaves an encrypted vault locked, since its key was only in RAM. `list_vaults` lists it closed with `uncleanClose`: the row reads Locked, with Unlock as its button and **Closed unexpectedly** in the place of its last-accessed date (`vaultRowWhen`; the tooltip, or the screen reader, says both), and the unlock window says in one line at its top that the vault was not locked normally (`unlockNoticeKey`), until an error shows there. It is one when:

| Case | Detected by |
|------|-------------|
| The session never closed | `.upriv/state.json` records the session as open (a `session` that does not read counts as open), and no live process holds `runtime/<id>.lock` |
| Different `store/` | `persistence.json` `content_hash` differs from both header files + the primary sealed index on disk. A missing hash or a read error is not a mismatch |

The record of the session goes with the next lock, and with a password, Unlock effort, or Storage change, an import, or a rebuild once it sealed the closed vault (`lock_closed_vault`); the wipe of a plain-text folder keeps it for the unlock after.

`list_vaults` lists a closed vault as `recovery` when something has to be settled before its unlock:

| Case | Detected by |
|------|-------------|
| Leftover `plain_text` folder (D) | `state.json` records a plaintext folder this device can reach that was never wiped (`leftover`). Each record, written before the folder's first byte, names the device that wrote it (its ID and system), the path, a token, the ID in the `.upriv-folder.toml` of its `upriv-unlocked` (`folder_id`), and when it was written (`created_at`). A record that does not read (its `device`, `path`, `in_data_folder`, `folder_id`, or `token`; an entry that is not an object, or whose `plain` is not a list, counts as one) is kept as it is: the vault is recovery, it does not unlock on any device and is not deleted (`plain_record_unreadable`), and the row says Upriv cannot read where its folder is (`plainRecordUnreadable`), with Forget (`plain_record_forget` with `unreadable: true`, which removes only that vault's records that do not read). A record goes only when wiped, on proof (that `upriv-unlocked` answers with the record's ID and nothing of the session is in it: the vault's folder is gone or holds no marker of that session, `gone`; a folder or marker that does not read proves nothing), or by Forget (`plain_record_forget`, the files stay). While nothing proves where its folder is (`away`; `elsewhere` for another device's record out of reach) the vault does not open on this device (`plain_folder_unreachable`), its unlocked folder group, mode, name, and id stay locked, and the row names the device and the folder with Retry and Forget. A folder that merely answers proves nothing: a mount point stays as an empty folder while its drive is away, and another drive can take the same letter. A record follows its folder to this device when that folder answers here with the session's marker (the list checks other devices' records, one time-limited check each on the folder lane). A rename, in Upriv or outside it, takes the vault's entry along (`move_vault_records`, which keeps what an id of a vault that is gone still names); the marker keeps the id it was written with, so its token alone names the session, and a folder on record for one vault is never another's orphan. A vault is not deleted while another device's record of it remains (`vault_plain_elsewhere`) |
| No header file reads (C) | Neither `vault.header` nor its copy holds a header |
| A password change pending | The header holds a `change` block (a crash during the change); the row is `recovery`, its recovery window says so, and its unlock asks for the new password |
| A password change unfinished | Files still on an earlier key (a stop, or a crash settled forward); the row is `recovery`, and its recovery window offers **Finish the change** (the Password screen) or Unlock, which opens it as it is |
| An import cut off | `vault_settings.toml` holds `[importing]` and nothing fills the vault now: no session of it in this process, no create or unlock of it running here, no live process holding `runtime/<id>.lock`. The create of an import writes the mark in the same save that makes `vault_settings.toml`, and the import drops it once every file is in and sealed, before its close (a phone's import session too: its finish seals first, and a failed seal keeps the mark and the session), so only a failure after files got in, a quit (Close now, an OS shutdown), or a crash leaves it. A quit leaves the vault as it is, whatever ended the import, and its close seals what the session holds. A failure seals what got in and closes the vault with the mark, then answers its error. The person's Stop drops the mark, once what got in is sealed: the vault closes and opens like any other, the import answers `stopped`, `unreadable` names the files the copy had already failed to read, and the log says `vault_import_stopped`. A Stop before any file got in deletes the new vault and the answer is `stopped` with `removed`. A failure before any file got in deletes the new vault. Only an import whose own session shows no file deletes the vault: one whose session a close took keeps the mark. A stopped or failed import whose seal fails keeps the mark and lets its session go unsealed, so the vault is in recovery, never deleted. A read the stop cut short reads as the stop (`Job::settle`), so a stop is never taken for a failure. The row is `recovery` with `importUnfinished` (label Import not finished), and its recovery window offers **Keep what was imported**, the unlock, or **Delete vault**, the Delete vault window. The unlock drops the mark before its session exists (a write that fails fails the open, so the vault stays in recovery), and its answer carries `importKept`. Nothing removes such a vault for the person. A create takes no mark its settings carry (a backup's or an export's `vault_settings.toml`), and a settings save keeps the mark on disk |

Work that panics while it holds an open session leaves that session unusable: every call on the vault answers `vault_session_broken`, its close ends the session as a crash would (nothing more is saved, the keys go, the mount is released) and answers the same code, and the next open recovers it (A).

**A drive that goes away under an open vault.** Work on a vault finds its files by path, and that path can lead somewhere else: a drive that lost contact comes back without what was never flushed, and another drive, an older copy, or another vault can take its place. So a session holds its `store/` open from the unlock on and knows the first bytes of the index file it last read or wrote (`StoreAnchor`, `HeldFolder`), and it checks both before it saves, replaces, or lets go of anything, at most every 250 ms for work that goes from file to file. A job on a closed vault, a create, and an import check the folder they write to the same way.

| What the check finds | What happens |
|----------------------|--------------|
| The same folder and index | The work goes on |
| The drive was away and is back, with nothing written and not flushed | The folder is opened again and the work goes on |
| The drive is back while something was not flushed, the path leads to another folder or to none, or the index file is another one | The store is lost to this work: `vault_drive_lost`, and nothing more is written there |
| The system cannot tell (a network or disk error) | Nothing ends: what needs the store fails with that error, and the session stays |

**A read-only disk.** Unlock, the exports, and every change write in the data folder first (the vault's lock among them), so on a disk that takes no writes they stop at that first write with `disk_read_only`, as an export into a folder on one does. The vaults stay listed, and the text says to copy the data folder to another disk, which only reads this one, and open it there. The `rpc_error` line names the code, and it is lost when the log sits on that same disk. A plain permission error, and a phone's card that gives no reason, stay `io_error`.

A storage-access folder has no handle to hold, so there the session counts its folder as away once an operation says its drive did not answer, and checks the index file and the blobs it wrote.

A lost store ends its session as a crash would (`session/ended.rs`): the vault leaves the open sessions at once, a thread of its own stops the work around it, wipes the keys, and releases the mount and the lock, and nothing is written. The vault is an unclean close (A), and unlocks once its drive is back. A job answers `vault_drive_lost`. While a vault is open the app asks `vault_sessions_ended` every 3 s (`useEndedSessions`), and at once when an answer says the vault is not open or lost its drive. Core then looks at the drive of each open vault, each within `FOLDER_STATUS_CHECK_LIMIT`, and answers the vaults that ended since the last call (`vaults`, each named once) with the waiting file notices. The app closes their file managers and names them in one toast. A session an import held is left out: the import's own answer says so. The log says `vault_session_lost` (`id`).

A file whose data is missing or damaged (B) fails only that file, with `vault_file_unreadable` (`details.problem`: `missing`, `damaged`, or `disk_error`); the vault still opens. The file's index node carries the mark (`problem`), sealed with the index and not counted as vault content:

| Mark | Set by | Cleared by |
|------|--------|------------|
| `missing` | The unlock that opens a session, from its one walk of `data/`, when a file's blob is gone; a read that finds the blob gone or cut short | That unlock when the blob is back; a whole read that succeeds |
| `damaged` | A read whose chunk fails its tag, or a link or special file in the blob's place | A whole read that succeeds |
| `disk_error` | A read that the disk answers with an error of its own (`io_is_disk_read`: a bad sector) | A whole read that succeeds; the pass after each open reads the file through again (§2.4) |
| any | — | Writing the file again, emptying it, deleting it |

The explorer tree carries the mark on each file (`FileTreeNode.problem`). The file manager marks the file and the folders above it, a bar counts them and can show only those files (opening their folders), and the editor explains the problem, offers Delete, and points to Backups. A PDF, audio, or video marked `disk_error` still opens in its viewer, which says so when the disk fails again. Range reads never clear a mark, and a read of a healthy vault does no extra work. Nothing else stops for such a file: `.7z` and plain-text `.zip` exports keep it with zeros (§5.1, §5.1b), the plain-text folder holds it the same way, close compaction skips it and packs the rest, and a seal skips a staged blob that is gone.

A bad sector stops no copy of the ciphertext either. A backup, a store `.zip`, and Export data folder read each blob through `GapReader` (`vault/unread.rs`), which gives zeros for each 4096-byte block the disk cannot read, so the zip is written and holds the rest. The blobs join `changed_blobs`, the log says `vault_blobs_unread` (`id`, `count`), and a file notice (`disk_error`, `blob`) tells the person once per launch for each vault; the list is read again when the copy ends (`useReloadAfterCopies`). When something did not read, core first asks whether the vault (or the data folder) is still there, so a drive that went away fails the copy instead of leaving a zip of zeros. A new vault reads its source the same way, a `.zip`, a backup, or a vault's folder, so a part on a bad sector counts as damaged and the rest comes in; in a `.zip` of files, the file on the bad sector is left out and named. There core asks at each block whether what was chosen still answers, and ends the import when it does not. A password change stops at a file the disk cannot read, before it rewrites it, with `password_change_file_unread` (`details.path`), which the screen shows with the file's name.

**Unclaimed data** is not recovery either. The unlock that opens a session, and the one before a password or Unlock effort change, finds every regular file `<id>.blob` in `data/` no file of the tree names and the index did not release: the newest bytes of a file when an older index came back, a blob put in by hand, or a seal that did not reach the disk. Export, the `.7z` password test, and probes leave `data/` as it is. Upriv deletes none of them, whatever their length.

| Blob | What the unlock does |
|------|----------------------|
| Not a regular file | Leaves it where it is and logs it; a file of the tree whose place it takes is missing |
| Named by the tree, in another shard folder of `data/` than its own, or right in `data/` (another program moved it; an unlock looks at the name and kind the folder listing gives, and at a folder that differs from its own only by case asks the blob's own path, so on a system that does not tell case apart nothing moves) | Moves it to its own place when that place is empty and its first chunk opens as its file's; the answer counts them (`blobsReturned`), a toast says so (`vaultOpenedToast`), and the log says `vault_blobs_returned` (`count`, and nothing that names a vault, a file, or a folder). Any other one, such as an older copy or a second blob of a file that has its own, goes to `unclaimed/` as the row below says. Nothing moves while its own folder cannot be listed |
| Listed as `released` by the index | Leaves it for the first seal that flushes, which takes it out by the Overwriting mode (§2.10); when this unlock marks a file missing for the first time, the index may be older than the blobs, so the released blobs are moved to `unclaimed/` like any other, taken off the list, and none is taken out |
| Any other no file names | Moves it to `vaults/<id>/unclaimed/`, beside `store/`, and records it in the sealed index (`unclaimed`, with `found_at`); a key copy behind the header turns `key_copies_due` on, so the pass gives it the header's |
| A copy a sync tool made beside a blob (`<id> (1).blob`, `<id>.sync-conflict-….blob`: a name that starts with the id and ends in `.blob`) | Moves it to `unclaimed/` the same way, whatever names the id: it may hold another device's version of the file, and in `unclaimed/` the pass and a password change reach its key copy. The log counts them (`vault_sync_copies_found`) |
| A file whose name is no blob's | Leaves it where it is and logs it (`vault_data_odd_entries`); a file in `header/` or `index/` that is none of the store's (a sync tool's `vault.header (1)`) is logged too (`vault_store_odd_files`) |
| Unclaimed, and named by the tree again | Moves it back to `data/` when its first chunk opens as its file's; one that does not, such as an older copy, stays unclaimed under its own name |

A newly unclaimed blob is matched with what the vault still has that names it: the blob's own newest recovery record (§7.4), then each backup zip, newest first, whose header has the same content identity. The first file naming the blob's id whose first chunk opens is the file it holds. A blob that holds the app's own file (the file-manager layout) is listed as released by its unclaimed name, so the seal the unlock asks for takes it out. Chunk AAD binds a version only an index or a record holds, so a blob none of them names cannot be read: it stays an unnamed piece. Every seal lists the blobs it drops in `released`, and when both index files open with different trees the higher `saves` wins (the primary on a tie), so a crash between a seal's two writes sends nothing to `unclaimed/`. When the records change, the unlock seals the index at once, so the records survive a crash and both index files match again, as a backup zip requires. A failed seal at a session open is logged (`vault_unclaimed_seal_failed`) and the open goes on.

The file manager shows a line under its toolbar while anything is unclaimed and a review window of Unclaimed data. Only the unlock moves data to `unclaimed/`, so the list (`vault_fs_unclaimed_list`) is read when the vault opens, when the review window opens, and after each put back or delete, which return the tree revision. A file can be put back (`vault_fs_unclaimed_put_back`): its blob moves into `data/` and the file returns at its path, its missing folders made again, or at a free name beside it (`name_2.ext`); when a file holds the path of one of its folders, it goes to the top of the vault. An unclaimed blob whose file id a file of the tree still uses (a sync tool's copy, an earlier write of a file) is refused (`vault_unclaimed_in_use`): an id names one file, so it goes back once that file is deleted. The seal that names it comes after the move is flushed, and a failed seal moves it back. A file or a piece can be deleted for good (`vault_fs_unclaimed_delete`, a job with a job id on the import lane, like the file manager's delete): by the Overwriting mode, `none` removes it, and `keys` and `all` strip it as far as its newest record and its grid tell, then move it into `erasing/` for the next normal close; its record in the index goes once its blob is gone or its move is durable. Past a second the file manager shows Deleting files… with its elapsed time and Stop, which deletes what it did not strip as it is. The window is laid out like Backups: a files section and a pieces section (with Delete pieces), and once it holds more than one item, a checkbox on each row and Select all above them, with Put back and Delete for every chosen item beside the row's own buttons (`useUnclaimedReview`). One call puts back or deletes every chosen item. A delete asks below the list (in the footer on a phone) and runs only once the person confirms, so a double click cannot delete, and a second press for an item already on its way is ignored (`useVaultUnclaimed`). Nothing else deletes what is unclaimed. Every move into or out of `unclaimed/` is flushed before the seal that records it. Files in `unclaimed/` that are not named like a blob are not the vault's and are left alone. Backups and store zips copy `store/` only, so they leave `unclaimed/` out, and their index copy holds the primary index, so a seal that stopped between the two files does not stop a backup; Export data folder copies it as it is, ciphertext. Vault Info shows its size (`vault_disk_usage`, `unclaimedBytes`) while it holds anything.

Both header files dead, gone, or older than the blobs: the open fails with `vault_header_unreadable` (no header file reads, or the password opens the key copy of a sampled blob that shows the header is damaged or older) and the unlock window offers the rebuild (§7.4), which reads the header back from the key copies; a new vault from a backup only when no key copy opens. An earlier password of the vault answers `password_outdated` where something still tells: a header older than the blobs, or a key copy a cut-off pass left behind the header. A password that opens neither a header block nor a sampled key copy is `wrong_password`. Up to 4 key copies are looked at, and an unlock that fails computes at most one more key than its header asks for, after the others. Both index files dead or gone under a header the password opens: the row lists as an unclean close (a changed index file changes the content hash, and both files gone count as a different store), the open fails with `vault_index_unreadable`, and the unlock window offers the rebuild (§7.4).

### 7.2 Actions

| Action | Effect |
|--------|--------|
| Unlock (A) | Opens the `store/` on disk with the password; the next close records its hash |
| Delete the folder (D, `vault_plain_leftover_remove`) | Wipe the leftover plaintext folder after the user confirms and leave the vault closed; `store/` stays as last saved. Unlock refuses until then (`plain_leftover`). It is a job (`usePlainLeftoverRemoveJob`, one at a time, on the pack lane so closes do not wait behind it): the window closes at once, the rest of the app stays usable, and the row shows `recovering` with its elapsed time and Stop. A stop leaves the files not reached yet and the vault in recovery, and files that could not be wiped keep it there too (`toast.recovery_incomplete`) |
| Create from backup (C) | Unpack a backup zip into a **new** vault — never overwrite the source |
| Rebuild from its own data (C, `vault_rebuild`) | Read the header back from the blobs' key copies when it is lost, and seal a new index from their recovery records when the index is lost (§7.4) |
| Unlock with the new password (pending change) | Settles the change forward; the old password cancels it only when nothing was converted (§3.2.3) |

### 7.3 Reopen after crash (no RAM session, `store/` still on disk)

**Typical case:** app quit, crash, or reboot — `state.json` is empty (`vaults: {}`), but `vaults/<id>/store/` still holds the last flushed ciphertext (and a leftover `plain_text` folder may wait for its wipe).

```text
vaults/<id>/store/ exists
state.json has no active session (not in RAM)
        │
        ▼
User Unlock → password
        │
        ▼
Validate header + index (§2.2)
        │
        ├─ leftover plain-text folder → recovery UI first
        └─ OK → session in RAM; the attach mounts the unlocked folder after
                    │
                    ▼
              User works / chooses Close
                    │
                    ▼
              action.close → flush session into store/
              the vault rests closed
```

**Rules:**

- Do **not** require re-importing from a portable `.7z` if `store/` is intact and checks pass.
- Password is required to derive keys and mount — nothing sensitive is restored from `state.json` alone.
- **Close** flushes the session into `store/` and leaves the vault closed.
- Portable `.zip` / `.7z` export remains a separate user action, not rest layout.

**Dead header or dead index:** rebuild from the vault's own data (§7.4); create a **new** vault from a backup or an export when no key copy opens, or when the person prefers it.

### 7.4 Recovery records and the rebuild

Each blob carries recovery records after its chunks (`store::record`): its file's index entry (`VaultNode`, without the problem mark) with the vault's content identity, the save number of the seal it was written for (`VaultIndex::saves`, one more each seal), and when. Each is sealed with XChaCha20-Poly1305 under the record key (HKDF `upriv-record-key-v1`) of the write key at the time it is written, and read by trying the keys the reader holds, newest first, AAD binding version, content identity, algorithm, `kind` `"record"`, the blob's file id, and `seq`, and is followed by a 20-byte footer (magic, `seq`, length, end of the previous footer), the only part readable without the key.

| When | Who appends it |
|------|----------------|
| The seal that first names a blob: a whole-file write, the seed, a pack, the copy of a blob whose flush failed | `StagedBlobs::sync` (`RecordsDue::Made`), or `ChunkBlobMutation::sync_before_index`, before the flush |
| An import, before the seal that names it | The import worker (`record_made_blob`, with the save number the next seal had when the worker began the file; any seal that lands meanwhile (another worker's or import's wave, the batch's timer, a flush, any other change the session commits) leaves it below the seal that names the blob, never above), on the original writer before its file flush. A failed record or flush prevents publication and ends the import with a destination error |
| The close of a session that wrote to the blob, or cut it to fewer chunks, after its last record | `StagedBlobs::sync` with `RecordsDue::All` at close, Close now included |
| Mid-session seals of a blob written in place or grown | None: a record lists every chunk, so one per batch of a large file copied through the mount would grow without end |

A record that a seal cannot write is logged (`vault_blob_record_failed`, counts only) and the seal goes on; an append (a record's or a chunk's), or a swap's first write, that stops part way cuts the blob back to its length, so it keeps its last record and the close goes on. That blob joins the sealed rewritten list: the next normal close writes its record, as it does for a listed blob whose newest record does not hold its file's entry as it is (a session that crashed after a seal), and only then overwrites its dead spans (§2.10). A record is never written over, except by the close's swap of a padded blob's newest record; a rename writes none. Chunk placement keeps off the blob's newest record, found from its last bytes when a write opens the blob and kept in the session (`SessionWrites::records`) once chunks follow it. The waste measure leaves the newest record out and counts older ones, so packing drops them. Opens, reads, writes, and exports never read records; the naming of unclaimed blobs (§7.1) reads an unclaimed blob's newest record, and the rebuild reads every blob's.

**Rebuild (`vault_rebuild`).** A job on the keys lane (`upriv-keys`, desktop and Android), started only from the unlock window after `vault_index_unreadable` or `vault_header_unreadable`, with the password typed there (`useVaultRebuildJob`, owned by the vault list; the window closes and the row shows `recovering` with its elapsed time and Stop). On a closed vault with no plain-text leftover:

1. A pending password change settles first, as at an open. Unlock under the open throttle; refuse with `vault_rebuild_not_needed` when a header and an index open together.
2. **The header** when it is lost or older than the blobs: the key copies of the header's identity (every one when none carries it) are grouped by salt and cost, the password is tried on the groups, those of the identity most blobs carry first, then from the highest generation down (8 at most), and the first that opens is written as both header files with a generation above every blob's (`vault_header_restored_from_key_copies`); none opens → `wrong_password`. When an index opens with it, the rebuild ends here. A header older than one blob's key copy whose key copy the password does not open is an earlier password (`password_outdated`). While a header file parses, a key copy at another `format_version` is damaged and skipped; with none, most key copies above this Upriv's number answer `file_too_new`, and nothing is written.
3. **The copy from before** (`copy_before_rebuild`): a Stored copy of `store/` in `saves/` of the data folder, or of the backup folder in use when the data folder has no room. Its index files do not open, so the pair check of a backup is left out. When it does not fit or fails for any other reason, the rebuild goes on without it; the result (`copySkipped`) and the log say why.
4. Name every blob in `data/` (`store::record::rebuild_tree`) from the newer of its own newest record (a blob whose last bytes are no record is searched whole) and the newest backup zip with the same content identity whose tree names it and whose first chunk opens from it (`unclaimed::name_from_backups`). The higher save number wins, the backup on a tie: a file renamed since its record takes its name from the backup, and a blob with no record still comes back. Order them by save number, then time, newest first.
5. Place each file at its path with the folders above it; a path a newer file took, or one under a file, is left. Folders and empty files have no blob: those of the newest backup whose index opens come back where their paths are free, so a folder emptied or removed after that backup may come back too, and an empty file whose id a placed file or a blob holds stays out.
6. Seal both index files (the save count goes on from the highest one read), record the new content hash and `index_hash` in `persistence.json`, where no zip from before counts as the vault as it is, and log `vault_rebuilt` with counts (`files`, `from_backups`, `left`, `unnamed`, `empties`).

No blob is moved, rewritten, or deleted. A blob nothing places stays in `data/`, and the next open sets it aside, named by its own record or a backup when one names it. A stop leaves the store as the steps before it left it: a header read back stays, and so does the copy; the seal refuses a stop. The result (`VaultRebuild`: `headerRestored`, `treeRebuilt`, `files`, `unclaimed`, `copy`, `copySkipped`) drives the toast (`vaultRebuiltToast`). Once the rebuild lands, the vault list opens the vault with the password the rebuild used (`openWithPassword`), so it is ready at once; the job holds that password only until it ends, and a failed open shows as any open's error. A rebuilt file holds what its record or backup names: as the last close, or the seal that made it, left it.

Reference: [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md).


## 8. Desktop UI (Electron)

### 8.1 Project structure

**Current scaffold:** see `ARCHITECTURE.md` §4:

```text
dev/
├── apps/
│   ├── desktop/                # React web UI (src/)
│   ├── mobile/                 # Expo / React Native scaffold
│   ├── electron/               # Electron shell (main/preload)
│   └── shared/                 # @upriv/shared — TS domain + service interfaces (no React)
├── crates/
│   ├── upriv-core/             # Shared Rust (all platforms)
│   └── upriv-daemon/           # Desktop RPC → upriv-core
└── docs/
```

### 8.2 Interface (v1 — specification)

An all-hidden list looks empty. Search results and Lock all availability use visible rows. Suppress headers of groups containing only hidden vaults, retaining their order when other rows move. Actual shutdown still locks every open vault.

**PRD:** §3.7 (RF-UI requirements). **v1 platform:** Linux + Windows + Electron; **dark** theme; **minimalist** UX.

**i18n:** load `dev/apps/shared/locales/{locale}.json` per `[ui] locale` in `.upriv/app_settings.toml`. No hardcoded UI sentences in Rust/TS — see `LOCALE.md`.

#### 8.2.1 Main screen — vault list

Single “home” screen: on launch, list **all vaults** in `<data folder>` **centered** vertically/horizontally in window (scroll if many). Rows appear in **`[vault] order`** (ascending); tie-break by `display_name`.

**Date in a vault row (desktop + mobile):** a row, and a card of the block view, shows the date and time the vault was last open with no words before it: while it is open, when it was unlocked; once locked, when it was locked. The tooltip, or the screen reader, says what it is.

**Rows on narrow screens (desktop + mobile):** vault rows and backup rows stay on one line at every width, with their buttons beside the name, and the name truncates. A vault row narrower than `VAULT_ROW_COMFORTABLE_MIN_PX` uses the compact chrome: no name circle, Unlock/Lock as an icon, a smaller status and date, and the date in numbers (`28/12/2026 22:58`, `formatIsoDateInNumbers`), so the two share a line. Its buttons also stand closer together, and a text that does not fit beside the status goes to a third line, which takes the row's inner padding and leaves its height as it is. The name takes all the room up to the buttons, with its marks right after it. Both apps give a row the same height and spacing at the same width (`vaultRowHeight`). A larger letter size of the phone leaves that height too: a row's letters grow only as far as its three lines fit (`vaultRowLetterLimit`). The block view is not affected.

**Dates (desktop + mobile):** every date and time on screen goes through `formatIsoDate`: the month as its first three letters in the UI language, so nobody takes it for the day, and four digits for the year. App settings, General choose the rest for every screen: the day first (the default, `28/Dec/2026`), the month (`Dec/28/2026`), or the year (`2026/Dec/28`), and 24 hours (the default, `22:58`) or AM and PM (`10:58 PM`). The screens read both with the language, as `dateFormat` of `useTranslation`. The choice is only about what the person sees: log files, records, and file names keep one form of their own, in UTC, and the Logs window shows a log's lines as the file holds them. A vault's welcome note keeps the form its date had when the vault was made.

**Paths on one line (desktop + mobile):** a path that has one line, such as a backup folder's or the folder of a file in Unclaimed data, is cut at its start when it does not fit, so its end shows (`PathLine` on desktop, `ellipsizeMode="head"` on a phone). On desktop the tooltip holds the whole path, and a path field (`PathField`) shows its end while nobody types in it.

**Reorder (v1+):** user may change order in two ways — (1) **`order`** field in vault settings (§8.2.4); (2) **drag-and-drop** on the list: press/hold a row (left grab handle or long-press on name), drag vertically, release → backend updates `[vault] order` for all moved vaults (atomic TOML writes). Drag handle must not fire row click or action buttons.

```
┌──────────────────────────────────────────────────────────────┐
│  Upriv                                          [+] New?   │  ← optional
├──────────────────────────────────────────────────────────────┤
│                                                              │
│     ┌────────────────────────────────────────────────────┐   │
│     │ ● vault-example-1  [💾] [⚙]  [  Unlock  ]          │   │  closed
│     └────────────────────────────────────────────────────┘   │
│     ┌────────────────────────────────────────────────────┐   │
│     │ ● vault-example-2 [💾][⚙]  [    Lock    ▼]          │   │  open + encrypted
│     └────────────────────────────────────────────────────┘   │     ▲ highlighted row
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

**Row — layout**

| Position | Element | Behavior |
|----------|---------|----------|
| Left | `⋮⋮` drag handle (optional) + `●` dot + **name** | Handle = reorder (§ reorder above); dot = state color; name click = row click |
| Right (→) | **`action.backups`** | Modal §8.2.3 |
| | **`action.settings`** | Modal §8.2.4 |
| | **`action.lock`** / **`action.unlock`** | Primary visual: ~1.2× icon height; bold weight |

Fixed order in right area: `Backups` → `Settings` → `Lock|Unlock`.

**Colors (dark theme — suggested tokens, tune in CSS):**

| State | Dot | Row (background/border) |
|-------|-----|-------------------------|
| `open` | `#3dd68c` | `border-left: 3px` + `background: rgba(61,214,140,.08)` |
| `closed` | `#6b8cff` | neutral (`--row-bg`) |
| `recovery` | `#f5a623` | `background: rgba(245,166,35,.12)` |

**Brand — wordmark color variants** (`dev/docs/brand/`; PNG rasterized from matching SVG):

| Variant | Hex | Files | Use |
|---------|-----|-------|-----|
| White | `#FFFFFF` | `Upriv-wordmark-white.svg`, `Upriv-wordmark-white.png` | Dark UI, splash, default header on `#0f172a` |
| Black | `#000000` | `Upriv-wordmark-black.svg`, `Upriv-wordmark-black.png` | Light backgrounds, print |
| Navy | `#0B0E1E` | `Upriv-wordmark-navy.svg`, `Upriv-wordmark-navy.png` | Brand wordmark on light surfaces |

Default in-app header: **white** variant. The wordmark keeps the U taller than the body of priv. The app icon keeps the U and puts a blue line in place of priv. App icon tile background: `#0f172a` (see `Upriv.svg` / `Upriv-icon.svg`). Brand sources: `dev/docs/brand/`; desktop UI copies: `dev/apps/desktop/assets/`.

**Row interaction**

```text
click(row) && !click(button):                (vaultRowClick)
  if session == open             → open the in-app file manager for this vault (never Lock)
  else if closed or recovery     → open Unlock
  else if active process has a modal → open that process's modal (Unlock, Settings password/kdf/storage, Export, Data folder, Import into vault, Backups, or Delete vault); never Stop or Cancel
  else                           → nothing

click(Unlock)              → modal/dialog password → open pipeline
click(Lock)                → close pipeline (→ closed)
click(Backups|Settings)    → stopPropagation; open respective modal
```

**Lock:**

- **`action.lock`** (single click): `close` → `persistence = closed`.

**Closing a menu.** A click outside a menu closes it, and so does a right-click anywhere, the menu itself included (`AnchoredPopover`, `ContextMenu`), so on desktop the right button opens and closes.

**More options inside a menu.** A menu shows what is used every day. Its other entries wait under its last row, **More options** (`app.menu.more`), which puts them in its place, in their order, with the menu still open. `useMoreOptions` decides it for every menu, desktop and phone: an entry waits when it has `more`, or when it is off (`disabled`). The places are read as the menu opens, so an entry that turns on or off meanwhile keeps its place. They wait again each time the menu opens, and a press within `ROW_ROLE_GUARD_MS` of their showing up is ignored, since the first one takes the place of the row just pressed. An entry that is off keeps its reason. When nothing else would show, they show directly. What runs is always in sight: the settings screen of a running change, Delete now, Cancel, and the Edit, Undo, and Continue of a data folder's delete.

#### 8.2.2 Modals and auxiliary flows

| Flow | Type | When |
|------|------|------|
| **Unlock** | Dialog/modal | Unlock button or after creating vault |
| **Vault settings** | Wide modal | ⚙ button |
| **Delete data folder** | Inline panel inside the choice card staged until Apply / Continue, then sequential queue with full screen for the active folder or card progress for another | More options of a choice's ⋯ menu, in Setup or Data folder |
| **Reset workspace** | Confirmation with unsaved tab count | More options of an open vault's Settings menu |
| **Backups** | Medium modal | 💾 button |
| **Recovery** | Modal; Delete the folder then runs on the row as `recovering` | Detection on startup / listing |
| **Closing** | Row badge + elapsed time; Close now under More options | During flush into `store/` |
| **Opening** | Row badge + unlock dialog (while open), elapsed time on a plain-text fill, Stop in place of Unlock | During Argon2 unlock |

**Open/close pipelines (v1):** one global **FIFO queue** — only one open/close/create runs at a time; further requests wait. Progress lives on the **row** (and the unlock dialog while it is open; lock opens no dialog); there is **no** blocking full-screen pipeline overlay and no **Continue in background**. A waiting vault says Queued until its turn; Stop drops a waiting open or create from the queue, and a running one through `job_stop`. A close has no Stop (aborting a flush would risk an inconsistent store); Close now hurries it. Desktop/mobile UI implements the FIFO queue in `useVaultPipelineRun`; live open/close call `vault_open` / `vault_close`. While a closed vault is exporting, changing its password, or changing its unlock effort, the row names that work and `vault_open` is refused until it finishes. That same hold refuses a data-folder switch. Close already shows Backing up… while its backup zip is written.

**Pipeline — errors and stuck states:**

| Area | Behavior | Notes |
|------|----------|-------|
| **FIFO queue** | `useVaultPipelineRun` queues jobs; the list shows `opening` / `closing` / `creating` | Daemon RPC `vault_open` / `vault_close` / `vault_create` |
| **User-facing errors** | i18n toast; `revertCloseFailure` on a failed close | Rust codes mirrored in `VAULT_ERROR_CODES` |
| **No cancel mid-flush** | PRD RF-UI-10 | Aborting a flush would risk an inconsistent store |
| **IPC timeout** | `vault_open`, `vault_create`, and `vault_close`: none (`NO_DEADLINE_MS`) | Open and create are jobs with Stop; a close has Close now. While a close runs the row reads `vault_close_phase` (`state`: `open`, `closing`, or `closed`; `phase`: `flush`, `erase`, `backup`, or `rotate` while closing; `progress` in `backup`, how far its zip got, as `job_status` answers it), names that step (Closing…, Overwriting…, Backing up…, Deleting backups…) in that step's color, and shows the elapsed time; the vault's Backups window shows that backup's bar while it runs, with Stop where Back up now was (`vault_close_hurry` with `backupOnly`: it ends only the zip, following the Stop confirmation setting, and the rest of the close goes on) and a line saying the next close writes the zip, and lists its zip once it lands. Close now is not offered while the zip is written; the rotation after it is hurried only by Close now |
| **State after a failure** | A failed close keeps the session open | `store/` is unchanged |
| **Queue after an error** | `failureMode: "advance"` starts the next job | No slot stays taken |

No separate Welcome screen in v1; on first run the Gate asks for the data folder.

**Where should the files go?** Before the password of a plain-text vault, when this device's lists hold no folder for it (its group leads to the app's, and the app's holds none), `vault_unlocked_destination` answers `unset` and this window offers Beside the data folder (chosen first), a folder added to the app's list, or one added to this vault's own list. A typed or picked folder is checked as it changes by the rules of the row it becomes (`plainPlaceProblem`: the path, a folder already in that list, and for the app's list the data folder or Beside the data folder), and on desktop then on the disk once the path settles (`folder_status`, as a list row); Continue waits until it passes, then saves the choice at the top of that list, as its fixed choice or a new row, and opens the unlock window, which looks the folder up again, names it, and warns when its drive is removable, network, or cloud (`PlainFolderClass`), as at every unlock. While another vault is open only this vault's own list can change (`no_open_session` on the app's list). A phone picks the folder (a grant).

**Unlocked folder of an open vault.** After an encrypted open the desktop calls `vault_unlocked_folder_attach` (§2.4) and shows its answer as a toast; `driver_missing` offers the installer (`UnlockedFolderDriverModal`) and attaches again once it is installed. The row's Open unlocked folder and the file manager's Show in unlocked folder and Open in terminal show only while the folder is in the OS (`useOsFolderReady`, asked again each second while the attach runs and each time More options opens); a vault with none offers none of them, and nothing is said.

**Plain-text record on another drive.** A vault whose plain-text record cannot be proven gone shows one line on its row naming the device and the folder, with Retry (a list refresh) and Forget (`plain_record_forget`, after a confirmation that the files stay on that drive as they are).

#### 8.2.3 Modal — backups

- Title: `modal.backup.title` — `<id>`
- Back up now and its status sit above the sections. The vault list owns a FIFO queue in RAM for manual backups (`useVaultBackupJob`). Each vault may appear once. Waiting requests hold their vault closed and show Queued and Cancel on the row and in Backups. Cancel removes that request by ID without calling core. The next backup starts after success, failure or Stop. Closing Backups keeps the queue. Quit and a data folder epoch change discard waiting requests. Backups during close or password changes remain part of their own jobs. Each folder is one collapsible section, the same card as the settings sections (`VaultSettingsSection` / `SettingsAccordionSection` with `aside`), in core's order: the one this device used last, the default folder, the others (`backupListSections`), each with the name of the device that wrote there. Its title is the folder's name, **Default folder** for the default one while it has none, or `Backups · <where it is>` for one with no name; folders of one name show where they are too (`backupFolderTitles`). **In use** marks the folder the next backup goes to, once core says it can take one. Inside it, under small headings, come its **Pinned** backups (`saves/`: pinned and named ones, never auto-deleted) and then its **Rotating** ones (`rotating/`, the oldest deleted per `[backup]` in the folder in use only). Each folder answers on its own (`useVaultBackups`): one on record shows at once, with a skeleton in the place of its backups until it answers; one whose call fails says why, with Retry, which asks that folder alone; and a reload keeps the list, the selection, and the open panel on screen. A folder shows while it holds a backup or cannot be reached, a tier only when it holds one, and `modal.backup.empty` says so when nothing shows. The section header holds its count and a select-all box that selects or clears every backup in that folder, pinned ones included (`toggleBackupSection`, shown partly checked when some are chosen), outside the expand button; the section shows its folder with a button to open it while it can be reached. A folder no longer in use is dimmed, with a line saying Upriv no longer writes or deletes there. A folder that cannot be reached shows its status with Retry, and Forget (`backup_folder_forget`) while the vault's record names it. Selection spans sections: while anything is chosen, the window's footer shows the count with Pin (`backup_pin` on those not pinned yet), Move, Export, and Delete, so choosing a row never moves the rows. A rotating row has a **Pin** button, and every row ends in one ⋯ menu, always last, as a folder list's row: Create vault from backup, Rename (`backup_rename`, which pins it; checked while its field is open), Move, Export, Open folder (while the folder answers: desktop shows the zip in its folder, a phone opens the folder, since the Files app would open the zip itself), and Delete under More options. **One panel** at a time (`useBackupPanel`) holds what Move, Export, Rename, or Delete asks: opening one closes the other, the same action again closes it, and it goes when its backups leave the list. It opens under its row for one backup and in the footer for the selection, above the actions, which stay as they are; a delete's confirmation opens under the list. While it acts on the selection, the boxes do not change.
- A phone lists the same sections; a folder there shows its tree's name, and its open button opens the tree in the Files app.
- **Move** (`useBackupMoveJob`) moves one backup from its row, or the chosen ones from the footer, into a folder of this device's lists. Its panel offers the folders that can take at least one of them, in the order of the lists, by the titles of the sections, and shows the chosen folder's path under the select. It has no field for another folder: one is added to a list first. While it runs, the panel shows the percentage and Stop.
- **Delete:** allowed while `action.delete_backups` allows it (the vault closed, in recovery, or deleting backups); otherwise the row's Delete and Delete selected are disabled and `modal.backup.delete_locked` shows under Back up now. The confirmation sits in the list's scroller, under the rows: a sentence naming each backup it removes (`modal.backup.delete_list_one` / `modal.backup.delete_list`), a line naming the vault's Overwriting mode, which the delete goes by (`modal.delete_mode.in_use`, no choice), then `modal.backup.delete_confirm` and the phrase `<vault-id>_<count>` (`backupDeleteConfirmPhrase`, `notes_1`, `notes_3`); Delete stays disabled until the trimmed input matches. It puts the delete in the vault list's queue (`useDeleteQueue`), and the selection lets those backups go.
- **Deletes in the queue:** backup deletes hold Unlock without changing the vault badge or adding row work. Clicking the vault opens Backups. Only this window shows the backup queue and its controls. A backup a running or waiting delete covers (`queuedBackupKeys`) reads Deleting… or Queued… and cannot be chosen, renamed, pinned, exported, or used to create a vault. The window's footer lists this vault's backup deletes in queue order (`BackupJobProgress`, the same panel as an export's): the running one with its bar and, while its mode overwrites, **Delete now** (after `DeleteNowModal`, subject `backups`); each waiting one with **Cancel** and `modal.delete.queued_note`. Zips whose delete did not finish (`deleting` rows no delete covers) are muted rows under their section, with one notice at the top of the list (`modal.backup.unfinished_notice`): **Continue**, and **Delete now** when one of them overwrites. The list reloads when a backup delete ends.
- RPC methods: `backup_folders`, `backup_folder_in_use`, `backup_folder_list`, `backup_delete`, `backup_pin`, `backup_rename`, `backup_move`, `backup_follow_rename`, `backup_folder_forget`. A row is addressed by its key (`VaultBackupEntry.key`, from core): its folder's reference, which of the two folders it is in, and the file name, `<ref>/rotating/<file>` or `<ref>/saves/<file>`, with `data` for the data folder. A key is never a path.

#### 8.2.4 Modal — vault settings

- Form generated from the `vaults/<id>/vault_settings.toml` schema (collapsible sections).
- **`[vault]` section** includes **`order`** (integer) — same semantics as list sort; user may set position manually when not using drag-and-drop.
- **Save (General):** if `display_name` changed vs baseline → **`vault_rename`** first (the folder and `[vault].id` change when the folder form of the name does; the vault's entry in `state.json`, with its recovery and its records of readable files, its group, and `last_opened` take the new id). A name another vault or a folder of `upriv-backups/` holds is refused and the folder stays. List/modal identity updates immediately after a successful rename, even if a later `vault_settings_save` of other settings fails. Other changed fields → **`vault_settings_save`** against the **effective** id. Under a name that makes another id, General counts the backups of the vault that are not on record here in this device's folders outside the data folder (`useOtherBackups`, which reads the folders once the name changes), one line for each folder, and offers **Take them too**, off every time. Once the rename lands, the vault list starts the move of the folders of backups (`useBackupsFollowJob`, one vault at a time): the row shows it on a line of its own, past `LOADING_APPEAR_DELAY_MS`, with the elapsed time and Stop, and the vault opens and closes meanwhile. A toast names each folder that waits for the vault's next backup (`toast.backups_follow_later`).
- **Unlocked folder** and **Backups** sections edit the vault's lists for this device (`FolderList`; other devices below, collapsed, once one has a group). The unlocked folder group is quiet-gated (`vault_quiet`); the encrypted switch shows only for an encrypted vault, unavailable on a phone. A save sends the lists' change (`vaultListChanges`), never whole lists.
- **No delete here.** The row's Settings menu shows **General**; under More options it keeps the other settings screens (Password, Unlock effort, Storage, Group), then **Delete vault** (`vaultSettingsMenuEntries`), which opens its own window (`VaultDeleteModal`), never a screen of vault settings. Delete vault shows only while a delete can start (`action.delete`: the vault closed or in recovery); an open vault's menu has **Reset workspace** in its place, beside Group. While a delete runs or did not finish, that entry is the menu's only one, so the window can reopen.

#### 8.2.4a Modal — Delete vault

- Body: `modal.delete_vault.help`, the hold line when a delete must wait (`vaultDeleteHold`: the vault not closed or in recovery, or an export or a move working on its backups), the mode (`DeleteModeChoice`: Overwrite the keys; Don't overwrite; Overwrite everything; with `modal.delete_mode.note`), starting each time the window opens on the vault's Overwriting setting (`overwrite` on the row), and the switch to also delete the backups in other folders, always shown and off each time the window opens, disabled with `modal.delete_vault.outside_backups_none` while the row's `outsideBackups` is not true (the row follows each close's and Back up now's answer, `withOutsideBackups`).
- Footer, in sight however low the screen and with a phone's keyboard open (on a phone lower than 480 dp, one on its side, the ID field comes after the choices and scrolls with them): the vault ID to type (`modal.delete_vault.confirm`, `input.trim() === id`; Enter runs it), Cancel, and **Delete vault** (red), which puts `vault_delete(id, { mode, outsideBackups, now: false, job })` in the vault list's delete queue (`useDeleteQueue`); a delete behind another toasts `toast.delete_queued`. One that did not finish shows `modal.delete_vault.unfinished` with its recorded mode and **Continue**, with nothing to type.
- Waiting in the queue: Queued…, `modal.delete.queued_note`, and **Cancel**, which takes it out of the queue. Running: its step (the mode's step until core names one), bar, and elapsed time (`job_status`), no footer, and `modal.delete_vault.running`, with `modal.delete_vault.running_delete_now` while Delete now applies; the window closes freely and the delete goes on. **Delete now** sits in the row's More options while the delete of the vault overwrites, behind its own confirmation (`DeleteNowModal`, `modal.delete_now.*`). The row's button is **Cancel** while it waits. A delete of backups has both in the footer of the Backups window, and its row shows a disabled Unlock.
- Groups have no danger zone either: a group's gear opens its Settings menu, **Group settings** and, under More options, **Delete group…**, each a window of its own, as a vault row's gear does.

#### 8.2.4b Inline panel — Delete data folder

Delete data folder, under More options of the choice's ⋯ menu, expands an inline panel inside that choice's own card (`DataFolderDeletePanel`), for Default and unchanged saved rows on this device, as row editing and row confirmation do. An explicit environment folder or a newer list disables it. Android hides Default while a row owns the root. The read-only probe supplies the name, vault count, newer-file warning, outside backup availability and plain-text warnings. The person enters `<name>_<vault count>`, chooses a mode (initially `keys`) and can include outside backups (initially off). Continue uses the mark’s choices. Confirming inside the card marks the choice for deletion with a badge and Undo (and saved rows removed from any `FolderList` likewise stay visible as marked for removal with Undo) until the window's primary Apply or Continue footer button is confirmed.

Confirmed list edits run first (`data_folder_apply`), followed sequentially by queued `data_folder_delete` jobs one at a time (non-active folders ahead of an active folder; waiting deletes can be cancelled). Switching away from the active folder cannot be combined with marking that active folder for deletion in the same Apply. Apply, Export, and further data folder deletions wait while the queue is busy. The active folder requires closed or recovery vaults and no running or queued work. Its progress screen blocks interaction until completion or acknowledgment of failure. On failure, probe again before returning to the Gate or the intact folder. Other folders show progress inside the choice card with Delete now during overwrite, allowing continued use of the active vaults. The queue survives closing the Data folder window. Each vault's backups in `upriv-backups/<id>/` go with it, by the identity `deleting.json` records. Once `.upriv` is gone, each of these goes only when it is Upriv's and empty: the `README.md` beside it, `upriv-unlocked/`, `upriv-backups/`, and the folder itself when it is named Upriv; any other folder that held the data folder stays.

#### 8.2.4c Inline panel — Export data folder

Export copy sits in the ⋯ menu of each choice of the Data folder window whose status reads a data folder, Default included, in sight while Delete data folder waits under More options (`modal.data_folder_export.action`, the `download` icon of a backup's Export). Setup has none. It opens `DataFolderExportPanel` inside that choice's card; one panel is open at a time, so opening Export closes a delete panel and the other way round. The panel says what the copy holds and what it holds back (`hold_note` for the data folder in use, `hold_note_other` for another one on desktop; always `hold_note` on a phone), then the name, the folder (`ExportFolderField`), backup scope (none by default), Include logs (off each time the window opens), and Cancel and Export, which waits on `dataFolderExportReady`: a usable name and a folder, no pick open, no export running, no Apply or data folder delete running or waiting, and, for the data folder in use (every choice on a phone), `dataFolderCanExport`. The copy is of that choice's data folder (`data_folder_export` with its `row`). While it runs the list is locked and the card shows the bar, the elapsed time, and Stop copy in Export's place, also when the window opens again (`job.target`). An export that ends or is stopped closes the panel, with a toast; one that fails keeps it open with the reason and the name as typed. On desktop only an export of the data folder in use holds the vault list (Open refused, new vaults waiting, `dataFolderExporting`); on a phone every export does. Export starts inside the card. Apply stays hidden during export and while the export panel is open without pending list changes.

#### 8.2.5 Front-end components (suggestion)

```
ui/
  App.svelte|tsx
  VaultList.tsx          # sortable list; drag-and-drop reorder
  VaultRow.tsx           # row + colors + click + drag handle
  VaultLockButton.tsx   # Lock/Unlock prominent
  modals/
    VaultSettingsModal.tsx
    VaultBackupsModal.tsx
    UnlockDialog.tsx
    RecoveryModal.tsx
  theme/
    dark.css            # tokens --row-*, --accent-*, --brand-*
```

**CSS tokens (suggested):**

```css
--brand-wordmark-white: #FFFFFF;
--brand-wordmark-black: #000000;
--brand-wordmark-navy:  #0B0E1E;
--brand-icon-bg:        #0f172a;
```

#### 8.2.6 Desktop RPC methods (UI)

The choice menu calls `data_folder_delete_probe` with the saved row number or `null` for Default. The folder check deadline includes target resolution. The preview reads header and plain-text marker versions without updating notices or logs. The inline panel checks the returned `rowPath` against its saved choice. The preview returns an opaque `confirmation` digest covering the choice, resolved path, directory identity (device and inode, Windows volume and file ID, or SAF document URI), active status, recorded choices and vault directory names. Confirmation starts `data_folder_delete` with `row`, `confirmation`, `mode`, `outsideBackups`, `now` and `job`. Core compares the digest during inspection and after acquiring the locks, before marking. A mismatch returns `data_folder_delete_changed` and requires another preview. Android additionally uses `data_folder_backup_trees` to mount outside trees.

**Transport:** React calls `desktopInvoke(method, params)` → Electron main → **stdio NDJSON** → `upriv-daemon` → `upriv-rpc` → `upriv_core`. No HTTP. Errors: `{ code, message, details? }`. A failed answer reaches the renderer as `{ ok: false, error: "code: message", details }`, since an error thrown across the preload keeps only its message, and `desktopInvoke` throws it as an `RpcError` with those details. Electron main answers the shell-only methods itself. See §8.3. **Daemon concurrency:** `vault_open` / `vault_create` (Argon2) run on a worker thread so light RPCs (settings, groups, list, close, …) are not blocked on stdin; still **one Argon2 at a time** (worker + core `UNLOCK_GATE`). The file manager's reads (`vault_fs_read_range`, `vault_fs_read`, `vault_fs_list`, `vault_fs_stat`, `vault_fs_search`, `vault_fs_problems`, `vault_fs_preview_fits`, `vault_fs_revision`, `vault_fs_unclaimed_list`, `vault_fs_os_path`) run on the read lane, four threads on desktop and on the phone, so a read that waits for its vault's session while it seals (an import, a close) holds neither stdin nor another vault's reads; its writes stay on stdin, in the order they come, and the app sends a read that must see a write once that write answered. Responses may complete out of order — Electron matches by request `id`.

`AppLogFile`: `{ filename, seq, isCurrent, createdAt, sizeBytes, lineCount, lineCountExact, content }` (`log_list` leaves `content` empty; `log_get` fills it).

### 8.3 RPC methods

`@upriv/shared` names every method: `CORE_RPC_COMMANDS` (desktop and mobile), `MOBILE_ONLY_RPC_COMMANDS`, and `SHELL_ONLY_RPC_COMMANDS` (Electron main). `rpc-methods.json` lists the same names, and tests hold it equal to `upriv-rpc` and to the Electron allowlist. `CORE_RPC_TIMEOUT_MS` gives each one its deadline.

| Area | Methods |
|------|---------|
| App | `app_version`, `device_info`, `app_settings_get`, `app_settings_save` |
| Data folder | `data_folder_resolve`, `data_folder_suggested_path`, `data_folder_list`, `data_folder_apply`, `data_folder_search`, `data_folder_returned`, `data_folder_give_up`, `data_folder_export`, `data_folder_delete_probe`, `data_folder_delete`, `data_folder_backup_trees` (Android), `data_folder_size`, `quarantined_file_list` |
| Folder lists | `folder_status`, `vault_unlocked_destination`, `vault_unlocked_folder_attach`, `vault_unlocked_folder_info`, `plain_record_forget` |
| Logs | `log_list`, `log_get`, `log_delete`, `log_event` |
| Groups | `vault_group_list`, `vault_group_create`, `vault_group_update`, `vault_group_delete`, `vault_group_set_collapsed`, `vault_group_reorder`, `vault_group_reorder_vaults` |
| Vaults | `vault_list`, `vault_create`, `vault_settings_get`, `vault_settings_save`, `vault_rename`, `vault_delete`, `vault_disk_usage`, `vault_change_password`, `vault_change_password_finish`, `vault_change_kdf`, `vault_change_storage`, `vault_blobs_update`, `vault_key_status`, `vault_rebuild` |
| Open / close | `vault_open`, `vault_close`, `vault_close_phase`, `vault_close_hurry`, `vault_plain_leftover`, `vault_plain_leftover_remove`, `vault_sessions_ended`, `vault_plain_sync`, `vault_plain_status`, `vault_plain_held_answer`, `vault_plain_send`, `vault_plain_unsend` |
| File manager | `vault_fs_list`, `vault_fs_search`, `vault_fs_problems`, `vault_fs_stat`, `vault_fs_unclaimed_list`, `vault_fs_unclaimed_put_back`, `vault_fs_unclaimed_delete`, `vault_fs_revision`, `vault_fs_preview_fits` (`{ id, path, kind }` → `{ fits, size, stamp }`), `vault_fs_read`, `vault_fs_read_range`, `vault_fs_write`, `vault_fs_write_range`, `vault_fs_import_os_file`, `vault_fs_truncate`, `vault_fs_create_file`, `vault_fs_create_folder`, `vault_fs_ensure_folder`, `vault_fs_delete` (`{ id, paths, job? }` → `{ revision, stopped }`), `vault_fs_rename`, `vault_fs_move` (`{ id, fromPaths, toFolderPath }` → `{ moved: { from, to }[], revision }`), `vault_fs_os_path`, `vault_fs_clipboard_write` (`{ id, text }` → `null`; `clipboard_unavailable` where core has no clipboard) |
| Export / import | `vault_export`, `vault_export_capabilities`, `vault_unfinished_sweep`, `vault_import_store`, `vault_import_7z`, `vault_import_files_zip`, `vault_import_os_path`, `vault_import_into`, `import_room`, `vault_import_probe` |
| Backups | `backup_folders`, `backup_folder_in_use`, `backup_folder_list`, `backup_preview`, `backup_pin`, `backup_rename`, `backup_move`, `backup_folder_forget`, `backup_follow_rename`, `backup_export`, `backup_write`, `backup_delete` |
| Jobs | `job_status`, `job_stop`, `job_skip_backup`, `job_hurry` |
| Mobile only | `device_identity_set`, `device_trees`, `vault_ingest_open`, `vault_discard_import` (only a vault an import is filling: one marked `[importing]` or recorded as an unfinished create; any other is refused, `vault_not_importing`) |
| Electron main | `app_exit`, `pick_directory`, `pick_file`, `reveal_in_file_manager`, `reveal_os_path`, `open_in_terminal`, `open_third_party_notices`, `winfsp_status`, `winfsp_install`, `fuse_status`, `fuse_install`; main sends `app_shutdown` to the daemon itself |

**Sizes for Info.** `vault_disk_usage` (a vault's `store/` and `unclaimed/`, and the items of `erasing/` with their bytes, `erasingItems` / `erasingBytes`, which Vault Info shows as Waiting to be overwritten while above zero) and `data_folder_size` (`{ bytes }`: every file in the data folder's `.upriv` and `upriv-backups/`) add up file lengths: links are not followed, file contents are not read, and a file that goes while they walk is left out; only the measured folder missing fails them. A walk of every file is slow on a slow drive, so both run on the folder lane (desktop and phone), never on the line other calls answer on: a slow walk holds back its Info row alone. App Info shows the data folder's size in its Data folder section, loading until it lands and a dash when the measure failed; a window opened again while the walk runs joins it (`useAppInfoData`).

**Files for Info.** `quarantined_file_list` (`{ vaultId? }` → `{ names }`) names the files Upriv quarantined under §3.2.4 (`<name>.corrupt.<stamp>`): with `vaultId`, those in that vault's folder; without, those in the data folder's `.upriv` and the data folder list's in the app home. It lists each folder once by name and reads no file, on the folder lane. App Info's Data folder section and Vault Info's Storage section each show it as Renamed files (how many, with their names, or None), loading on its own and a dash when the listing failed, and beside it Unsupported file format: one line per file of `tooNew` (the data folder's own files in App Info; the vault's, and `state.json`, which every vault's work needs, in Vault Info), with the number it holds and the highest this Upriv reads, or None; both header files of a vault read as one line.

**Third-party notices.** Every package carries one text file naming the software of other authors it includes, each with its license, where its source is, and the notices its license asks to keep: `THIRD-PARTY-NOTICES.txt` in the desktop packages' `resources/` (electron-builder `extraResources`), and `third-party-notices.txt` in the APK's assets. `scripts/third-party-notices.mjs` writes it from what the build includes, with no dependency of its own. `desktop` (`npm run build:notices` in `apps/electron`, which each of its packaging scripts runs first, from the package list of the window's last build) names the Rust crates `upriv-daemon` and, on Linux, `upriv-fuse` link for the host, the npm packages of the window's bundle, the fonts and pdf.js files, Electron (whose package keeps Chromium's notices in `LICENSES.chromium.html`), the WinFsp installer on Windows, and the libraries of the AppImage's `usr/lib` on Linux. `android` (`npm run build:notices`, which `npm run android` runs first) names the Rust crates of `upriv-ffi` for the Android targets, the packages of the Metro bundle and of the PDF viewer page, the Android libraries Gradle resolves for the app, and the code of other authors inside their native libraries. A component whose license, source, or license text the script cannot name stops it: what no manifest lists is named in `scripts/notices/components.mjs`, and standard license texts are in `scripts/notices/licenses/`. Each mode also writes a stamp of its notices (`scripts/stamp.mjs`, `target/notices/<mode>.sha256`): the SHA-256 of the notices and of the files that pin what they list (the version, the Rust toolchain and lockfile, the package lists the builds write, the npm lockfiles, and the module's Gradle file). The desktop's `afterPack` and the `upriv-core` module's Gradle build check it, so no package is built without its notices, or with notices that no longer match their stamp. The last row of App Info's App section opens the file: the desktop asks Electron main (`open_third_party_notices`), which opens it in the system's viewer (outside a package, the one a run of the script wrote in `target/notices/desktop/`); the phone shows it in a window, read from the assets (the module's `thirdPartyNotices`). Expo Go carries none and says so.

**New versions.** Upriv makes no request to look for one. `UPRIV_REPOSITORY` (`@upriv/shared` `domain/app-info`) is its page on GitHub: App Info links to it right after the version, and Help under Updates, above Licenses. A press opens it in the system's browser, as the links of a note do.

**New vault's note.** `buildVaultWelcomeFiles` (`domain/vault-create/welcomeReadme.ts`) writes the `README.md` a create sends core, every sentence from `vault.welcome_readme.*` and every setting, button, and window by the key its screen uses. What it says of other programs follows the vault's storage mode and whether a phone makes it (`onPhone`).

**Data folder export.** `data_folder_export` copies a choice of this device's data folder list (`row`, or null for Default) into `<name>.zip`, which holds `<name>/Upriv/` whatever the folder holding the data folder is named: `README.md`, `.upriv/`, optional backups. Encrypted vault ZIP and data folder exports offer no backups (default), the folder in use per vault, or all known backup folders. The preview shows paths, counts and sizes, all in the choice's own card: its one folder and the total, or the total and a line for each folder that holds a backup or does not answer. Skipping unavailable folders requires explicit consent. The data folder copy puts backups in `<name>/Upriv/upriv-backups/<id>/saves/` and clears rotation history while retaining unfinished deletes. Other files and subfolders in those directories stay out. `logs/` holds the session logs only with `includeLogs`. Once unzipped, `<name>` or `<name>/Upriv` opens as a data folder. Every vault of that data folder must be closed or in recovery; the data folder in use, and every choice on a phone, also needs no vault work running in the process. Before reserving a ZIP, check `state.json` and each vault's `persistence.json` without repair. A future version returns `file_too_new`. An unreadable record file or a state snapshot needing corrections returns `data_folder_export_invalid_record`. Skip quarantined copies of those records. The archive uses only the checked snapshots, with outside backup references removed except those needed for unfinished deletes.

**Vault export.** `vault_export` takes the folder chosen in the export option (`destDir`) and writes `{display_name}-upriv.zip`, `{display_name}-sevenzip.7z`, or `{display_name}-plain-text.zip` there (`export_stem`), holding its two-folder package (`<stem>/{vault_id}/…`). `includeWorkspace` and `includeSettings` choose what `<stem>/.upriv-meta/` carries in the last two. Individual vault and backup exports omit device folder lists. Whole data folder copies retain device settings. The store ZIP holds unchanged ciphertext ZIPs directly under `<stem>/upriv-backups/` beside the vault folder. Name collisions take numbered suffixes. Import checks vault identity and places accepted backups in `saves/` of the first folder of the new vault’s backup lists that works, without replacing files. The wizard explains the destination when bringing backups. `includeBackups` accepts `none`, `in_use`, or `all`. Explicit consent to skip unavailable folders uses `available_in_use` or `available_all`. The `backup_preview` response gives each folder an `availability` of `ready`, `skippable`, `refused` or `too_new`. Only skippable folders can be omitted with consent. A refused folder (one that does not list, sits under a link, or holds a zip whose read failed) or a newer backup blocks its scope even when other entries were listed. Export checks the selected scope again before collecting files. A `.7z` and a plain-text `.zip` carry none: a vault made from either has a new identity, which no backup opens. The store ZIP probe reports the backup count. Import offers to bring them by default. A stop or failure before publication removes staging with the unfinished vault. The sweep checks that the vault and staging markers match the device record before removing unfinished staging or completing publication. A durable `persistence.json` means publication can resume. It asks for the room first (`room_for`): the most the file can take, for the store `.zip`, the plain-text `.zip`, and a `.7z` with no compression, against the free space of the folder's drive (`export_space_short`) and the largest file its file system holds (`export_file_too_large`; FAT32 stops at 4 GiB). A write that runs out of either later answers the same, as in a backup export, and Export data folder checks both too. It never replaces a file already using that name: it takes the next free number after an underscore (`{display_name}-upriv_2.zip`, `{display_name}-upriv_3.zip`, …, with its outer folder named the same); a file that arrives under the name while it writes moves the file to the next number and logs `vault_export_numbered` (`format`, `id`, `number`; no name or path). It refuses a folder inside a `.upriv` (`export_destination_reserved`) and one that is gone or does not answer (`export_folder_not_found`), as every export does. The answer is the written `path`, its `size`, and `unreadable`: the files a `.7z` or plain-text `.zip` kept with zeros (§5.1), as UI paths. The UI toast names a numbered file and those files (`vaultExportToast`). A `.7z` export unlocks the vault with its vault password (`password`) inside this call, through the same unlock limit as open, and encrypts the `.7z` with `archivePassword`: `wrong_password` or `vault_unlock_blocked` comes back before any file is written, and the Export window marks its vault password field. Any other failure of an export shows why above the window's button, with what was typed kept, until something in it changes or the next export starts (`windowFailure`, `windowShowsFailure`); on a phone, a readable export whose unfinished file may still be in the folder says so there until the window closes. A window already closed gets a toast. Under the vault password the `.7z` option asks which password the `.7z` takes (`SevenZipPasswordFields`): **Same as the vault's**, the default, with nothing more to type, **A new password**, whose password and confirm fields sit in that option, with the weakness line (§3.2.3b) and the mismatch line under the confirmation, or **No password**, apart from the other two in More options, which turns the whole `.7z` card **Insecure**, red with a warning, and switches off the encrypt-file-names switch without changing its value. `sevenZipProtection` sends `archivePassword` with the one chosen, or `archiveUnencrypted: true` (§5.1b); both or neither is `invalid_request`. An insecure export asks for a second press (§3.2.3b). Each option shows its passwords and its folder. What it can leave as it is waits below them in a closed **More options** section: the backups of the store `.zip`, the compression, the encrypt-file-names switch, and **No password** of the `.7z`, and what `.upriv-meta/` carries. Its header says, closed or open, which backups the `.zip` takes, and that a `.7z` leaves its file names readable (`vaultExportOptionsSummaryKey`). It stays open while the chosen backups hold Export, and while **No password** is chosen. While the export runs, the window's one footer button is **Stop copy**: it sends `job_stop` (`by=user`), shows Stopping… until the call settles, and a stopped export ends with `toast.vault_export_cancelled` and no file left. Once every byte is in, the flush and the rename are the job's last step: Stop is disabled and a late `job_stop` gets `job_not_stoppable`.

**Folder lists.** `device_info` answers this device's `id` (or null) and its `system`. `device_rename` checks the activation and expected label before saving. `folder_path_preview` returns the resolved and stored spellings without probing the destination. `device_identity_set` (phones) takes `machineId` alone. `folder_status` takes `list` (`data_folder`, `unlocked`, `backup`), a `path` (absent for Default), and an optional `vault`, and answers the row's state and details (§3.5.1). `app_settings_save` and `vault_settings_save` take `lists`, the change each list made per device group, and return `deviceRegistryPending`. A pending registry means the lists were saved but a label may still have to be released (a vault was skipped) or the label write failed. Entry and the next list edit retry it. The window shows every notice of one save in one toast. App saves also return `unchangedVaults` for incomplete removals, and both saves and `data_folder_apply` return `unchangedNames`, the folders that did not take a new name. `data_folder_resolve` takes `initialSettings` (the defaults it writes for a missing `app_settings.toml` keep the Gate's locale) and answers `found`, `needs_setup` (`reason`), or `choice_failed` (`choice`, `reason`, `ended`), each with `fileNotices` and `tooNew` (§3.2.4), which `vault_list` carries too. `found` carries `awaiting` while a choice above the one in use is away, and once, when another data folder than the one this device used last opened, `switch` with `last`, the one used last. `data_folder_list` answers every device's group (`list`), the choice `inUse`, where Default is (`defaultFolder`), and the data folder the environment sets (`explicit`); `data_folder_apply` takes the list's `changes`, `open` (a choice to open for this run), and `initialSettings`, answers `rootPath`, `source`, `switched`, `firstAway`, and `ended`, and carries no file notices (the Gate's resolve after it does); `data_folder_search` is a job that answers `found`, `switch`, and `ended`; `data_folder_returned` answers `choice` and `waiting` (§3.5.3). `folder_status` and `data_folder_status` carry `foundAt` for a folder its ID found elsewhere, and `name`, what the folder says of its name (§3.5.1). `vault_open` answers `switched` when a plain-text unlock went to another folder than last time, and `storageReset` (`saved` / `unsaved`) when it reset the storage value. `vault_unlocked_destination` takes `id` and `mode` and answers `off`, `unset`, `folder` (`path`, `class`, and `skipped`, why the first of the lists is not used), or `unavailable` (`path`, `reason`), writing nothing (§3.2.3c). `vault_unlocked_folder_attach` (a job) answers the attach (§2.4); `vault_unlocked_folder_info` gives Vault Info the vault's choice, its folder there, and whether it is mounted. `vault_fs_os_path` answers `ready` with the path, `attaching`, or `none`. `plain_record_forget` takes `id` and one of `token` (a record that reads) or `unreadable: true` (every record of the vault that does not read); both or neither is `invalid_request`. `vault_list`'s rows carry `plainRecordUnreadable`, and `vault_close`'s answer `persistenceSkipped` (`too_new`, `io_error`) when the close could not read `persistence.json` and wrote no record, backup, or rotation. `device_trees` (phones) answers the tree URIs this device's rows name.

When the close skips the record, `outsideBackups` is null and both clients keep the row's value. The list compares the store with the hash sealed by that close, held in RAM per vault directory until a successful store hash write or completed vault deletion. An interrupted deletion keeps the hash. On Android each storage tree has its own key even when the mount path is shared. The hash follows a vault rename only after the rename succeeds. After restart, an outdated hash in the file can show recovery until the next close. Unlock still works as usual.

**Backup folder recognition.** Resolve the saved path on this device without creating or requiring a folder ID. Read each ZIP’s `.upriv-meta/upriv-backup.json` for its original timestamp and check its store against the vault. A manually copied backup remains visible under any valid ZIP name. The records of the zips Upriv wrote, is deleting, or moved carry that timestamp (`written_at`), so a drive that comes back under another device number is still recognized, and a different zip at the same path is never rotated or deleted by them. A copy with the same timestamp counts as the zip the record names. It never controls listing or import.

**Backup folders.** `backup_folders` takes the vault's `id` and answers `{ folders, order }` with no look at any drive. Each folder has its key (`folder`: `data`, a reference of the vault's record, or `vault-<row>` / `app-<row>` for a row that record does not name), `path`, `name` (the one the lists keep), `device` (`{ id, system }`, null for the default folder), and `recorded` (the vault's record names a zip there, or a delete that did not finish); `order` holds the keys of this device's lists, in the order a backup tries them. `backup_folder_in_use` answers `{ folder, status }`: the first folder of the lists that can take a backup now, or the first of them, with why, while none can. `backup_folder_list` takes `id` and a `folder` and answers what it holds: `folder`, `path` (where it is now), `name` (the one its own file holds, or null), `status`, `entries`, `tooNewCount`, and `unreadableCount` (the zips there whose read failed, never listed, which the window counts and which keep a record of them from being forgotten), each entry with its `key`, `stamp`, `fileName`, `name`, `vaultId`, `createdAt`, `sizeBytes`, `pinned`, `path`, `weakerUnlock`, `strongerUnlock`, and `differentPassword`. `backup_write` answers `{ backup, switched }`, and a close's outcome carries `backupSwitched`: the folder the zip went to when it is another one than last time (`Switch`, §3.5.1). `backup_pin` takes `id` and `key`. `backup_rename` takes `id`, `key`, `name` and answers the renamed entry. `backup_folder_forget` takes `id` and a folder reference. `vault_delete` takes `{ id, mode, outsideBackups, now, job }` and answers `{ outside, folders }` (`none`, `kept`, `removed`, `failed`). `backup_delete` takes `{ id, keys, now, job }` (no `mode`: it goes by the vault's Overwriting setting, and one sent is refused) and answers `{ removed, keptFolders }`; `backup_folder_list` also lists the zips whose delete did not finish (`deleting`: `key`, `fileName`, `name`, `pinned`, `sizeBytes`, `mode`). `vault_delete`'s `mode` is `none`, `keys`, or `all`; any other value, or none, is refused (`invalid_request`). A stored mode, or one in an answer the apps read, that Upriv does not know reads as `keys`. `data_folder_export` takes `row` (a saved row of this device, or null for Default), `includeBackups`, and `includeLogs`. `folder_status`, `data_folder_search`, `vault_unlocked_destination`, `vault_unlocked_folder_attach`, `backup_folders`, `backup_folder_in_use`, `backup_folder_list`, `backup_pin`, `backup_rename`, and `backup_folder_forget` run on the folder lane (`Lane::Folder`, several slots, `WorkerPool`), so rows check in parallel and a drive that stops answering holds nothing else up. Android's `CoreLanes` gives every method the lane `wire.rs` gives it, on pools of its own; a `upriv-daemon` test reads its table and fails when one differs.

**After a rename.** `vault_rename` answers `backupsWaiting`, the folders of this device that wait for the new name. `backup_follow_rename` takes `id`, `previousId`, `takeOthers`, and `job`, and answers `waiting`, the ones that still do (§2.9). `previousId` finds the folder in use of a vault no record of which names one yet, such as a vault made from a backup of itself.

**Backup movement.** `backup_move` takes `id`, `keys`, `folder` (one of the `order` of `backup_folders`; any other is refused, `backup_unavailable`) and `job`. A pinned backup goes to `saves/` there and any other backup to `rotating/`, one already there is left alone, and the folder in use does not change. Upriv tries a rename first (`rename_there`), which works while both folders are on one drive: the zip is the same file, nothing is left to erase in any Overwriting mode, and the room there is not asked for. The rename goes first and one write of `persistence.json` moves the record after it, since what a record of an unfinished zip names is removed; a write that fails takes the zip back, unless the record already names its new folder, and a crash in between leaves it in its new folder, rotated by nothing and listed once that folder is in use or holds another zip on record. A name taken meanwhile takes the next free one. Any other refusal, and a storage-access folder, takes the copy: each file is copied to an exclusive partial file, synced, compared byte for byte and published without replacement. Where directory flushes are supported, Upriv syncs the destination directory and its parents up to and including the chosen folder before the source goes. A flush failure there leaves the source intact and can leave a second copy at the destination. The source goes as a deleted backup does (§2.10), in the vault's Overwriting mode: recorded in `backups_deleting`, set aside as `<name>.deleting`, erased, and removed, so a move cut short there leaves a delete the Backups window offers to continue. The vault folder's lock is held to start a copy and to publish it, never while bytes are copied or overwritten, so the vault opens and closes meanwhile. The record of a moved zip keeps its place in `backups_written`, so rotation takes the zip when its turn by age comes. A `.partial` that could not be removed there keeps its name taken. Stopping a batch leaves completed moves in place. The destination is validated again for each item.

**Backup export.** `backup_export` takes the backups' `keys`, the folder chosen in the Backups window (`destDir`), and a `job`. Each exported backup is a Stored `.zip` holding its vault in `<stem>/<backup_vault_id>/` (the same two-folder package a vault export writes, with `<backup_vault_id>` the folder the backup holds). One backup writes `<name>-backup.zip` when named or `<stamp>-<id>-backup.zip` when unnamed; several go into one Stored zip, `<id>-backups.zip`, whose entries sit under `<id>-backups/` and hold each packaged `-backup.zip` file streamed directly with no temp files (names shared between folders are told apart: `saves-<stem>.zip` for a pinned one, `<ref>-<stem>.zip` for a zip outside the data folder, `<ref>-saves-<stem>.zip` for a pin there, or `<stem>_2.zip` when two backups share a display name). Like a vault export it never replaces a file already using the name: it takes the next free number after an underscore (`<id>-backups_2.zip`, `<name>-backup_2.zip`, `<stamp>-<id>-backup_2.zip`, with its outer folder named the same) and logs `backup_export_numbered` (`id`, `number`). It refuses the folders a vault export refuses. A backup that unpacks to more than 8 times its size, or with an entry that holds more or less than it declares, is refused and leaves no file. A part whose bytes do not match its checksum goes in as it is, under that same checksum; the answer counts them beside `path` and `size` (`partsDamaged`), the toast says how many (`backupExportedToast`), and the log says `backup_export_parts_damaged` (`id`, `count`). Progress counts the payload bytes streamed from the source backup entries. Backups are frozen files, so the vault may be open and every other export stays free; delete and rename of that vault refuse with `vault_settings_busy` until the export ends, and the settings window locks both with copy naming the export (`backupCopyVaultIds`, edit-policy `backupCopyLocked`, `vaultDeleteHold`). The export holds the zips it reads (`BackupReadGuard`), as a create from a backup holds the zip it copies: `backup_delete` and `backup_pin` of one of them refuse with `backup_in_use`, and close retention leaves it for a later close. It runs on the same lane as `vault_export`.

**Imports.** `import_room` (`{ bytes, files, largest }`, answering `{ limit }`, `limit` `null` when no file is too large) and the errors of the import rule (§5.1): `import_blocked` (`count`, `items` with `path`, `reason`, and a folder line's `files`, `whole`), `import_space_short` (`needed`, `available`), `import_unpacks_large` (`packed`, `bytes`, `files`), `import_source_gone`, and `import_source_unreadable` (`reason`) for one file of the file manager's batch. What was chosen and cannot be used, damaged as a whole or holding what a vault cannot keep, answers `import_archive_invalid`: it is at fault, not the vault it was for. A reason is `permission`, `missing`, `unreadable`, `link`, `special`, or `too_large`, and for an archive's file also `unsupported`, `locked`, or `damaged`. `vault_import_7z` and `vault_import_files_zip` take the person's answers as `leaveOut` and `allowLarge`. An import's answer names the files its copy left out in `unreadable` (`{ count, items }`), and counts the names it made portable in `renamed` and the files that changed while they were read in `changed`, as the answer for one file of the file manager's batch says of that file (`{ path, revision, changed }`); `vault_import_store` answers `{ vault, partsDamaged, backupsLeftOut }`. `vault_import_probe` takes `kind` (`zip`, `seven_zip` with `archivePassword`, or `folder` with `name`) and `archivePath`, with a `job` for the last two; it answers §5.1's fields with `ok`, which is `false` only for a password that does not open the `.7z`. `vault_import_into` is §5.1's import into a closed vault.

**Jobs.** `data_folder_delete` shares the delete lane with vault and backup deletes. Its steps are `overwriting_keys`, `overwriting_all` or `removing`. It has no deadline or Stop. Delete now sends `job_hurry` while overwriting. Other jobs include `vault_open` (with the fill of a plain-text folder), `vault_create`, every import (`vault_import_store`, `vault_import_7z`, `vault_import_files_zip`, `vault_import_os_path`, `vault_import_into`), `vault_import_probe` for a folder and for a `.7z`, the file manager's `vault_fs_import_os_file` and the phone's `importContentUri`, `vault_export`, `backup_write`, `backup_export`, `data_folder_export`, `vault_plain_leftover_remove`, `vault_change_password`, `vault_change_password_finish`, `vault_change_kdf`, `vault_change_storage`, `vault_rebuild`, `vault_blobs_update`, `vault_delete`, `backup_delete`, the file manager's `vault_fs_delete` and `vault_fs_unclaimed_delete` (on the import lane; a normal close waits for them and Close now stops them), `vault_unlocked_folder_attach`, and `data_folder_search`. Each request carries a `job` id the UI makes with `newJobId`; the phone's import of a picked folder reuses one id for its create and every file. A job has no time limit (`NO_DEADLINE_MS`, docs rule `operation-durations.md`): `job_status` reports the bytes it has done, whether it can still stop, and, for a job made of steps (the two changes, Finish, the Storage change, the deletes, a create that imports, the pass after an open), the `step` it is in (`unlocking`, `backing_up`, `applying_effort` while a change derives the key at the unlock effort the vault will have, as long as an unlock at that effort, `rewriting_files`, `finishing`, `updating_key_copies`, `updating_sizes`, `checking_files`, `overwriting_keys`, `overwriting_all`, `removing`, and `importing` once a create's vault is made; `null` for the others), and stays `null` while the job waits for its lane, which the UI shows as Queued. The two changes refuse a stop while their header commits, then start over (`start_over`) so the pass after it can be stopped. The password change, Finish, the Unlock effort change, the Storage change, and the rebuild run on the keys lane, both deletes on their own lane, and the pass after an open on its own, so none waits behind another vault's long work or holds a close. A running delete of a vault or of backups has no Stop: `job_hurry` (`{ job }`, answering `{ hurried }`, logged as `job_hurry_requested`), offered while its mode overwrites, removes at once what it has not overwritten. A stopped file manager delete answers `stopped`: the delete is sealed, and what it had not stripped is removed with no overwrite. The UI runs deletes one at a time from its queue (`useDeleteQueue`), where a waiting one can be cancelled. `job_skip_backup` stops only the zip a password change writes in its `backing_up` step (the Backups window's Stop): the partial zip is removed, the change goes on, and its result says `backupSkipped: stopped`; it answers `stopping: false` when the job writes none now, and logs `job_backup_skip_requested`. `job_stop` (`by`: `user`, or `auto_close` for an auto-close with `when_busy = "close"`) stops it; a stop for a job still waiting is kept, so it ends as soon as it starts, and a job in its last step refuses with `job_not_stoppable`. A stopped job fails with `job_stopped` and leaves nothing: the export's `.upriv-part`, the save's `.partial`, the data folder's `.zip.upriv-part`, and the copy's `.upriv.upriv-part` are removed, a plain-text export's is overwritten first, a stopped create or vault copy deletes its new vault, as does an import stopped before any file got in (the answer is `stopped` with `removed`, naming files the copy had already failed to read), while one stopped with files in keeps them and closes the vault (`stopped`, naming those files), and so does a stopped import into a vault, a stopped password change keeps the old password (its start backup stays pinned; a partial one is removed) and gives the vault a fresh write key, a stop during a change's key copies pass leaves the change made, a stop of the pass after an open leaves the rest for the next open, a stopped Storage change writes nothing, a stopped rebuild leaves what its steps before it wrote (a header read back, the copy) and both index files as they were, and a stopped file manager import leaves no file. A stopped `vault_plain_leftover_remove` leaves the leftover files it did not reach. A normal quit waits for the jobs; `app_shutdown` then stops any left, and any that starts after it. The log records each stop (`job_stop_requested` with `by=user|auto_close`, `jobs_stopped_on_quit`), each job's end (`job_ended` with `outcome=done|stopped|failed`, and for a failure its reason with no path; a stop that ends a job with what it kept, as an import that keeps the files that got in, is `stopped` too), and the removal of its unfinished file (`partial_removed`, or `partial_remove_failed` when the file stays).

### 8.4 Launch

No command-line argument picks the data folder. `UPRIV_DATA_FOLDER` overrides the resolved folder for the whole process (§ data folder discovery in `.agent/AGENT.md`). Electron's `--dev` loads the Vite renderer; the portable AppImage and exe keep their app home beside the downloaded file.

---

## 9. Mobile

### 9.1 Stack (Android; iOS later)

| Layer | Technology |
|-------|------------|
| UI | React Native + TypeScript |
| Bridge | Expo module `upriv-core` → UniFFI Kotlin (JNA) → `libupriv_ffi.so` on Android; iOS later |
| Core | `upriv-core` (same crate as desktop; compiled per target) |
| 7z | `sevenz-rust2` inside `upriv-core` (no `7zz` binary in the APK/IPA) |

**Packaging:** one APK contains RN UI, UniFFI bridge, `libupriv_ffi.so`, and the third-party notices of what it carries (§8.3) — not separate apps. `npm run build:ffi` builds that library for each Android ABI and writes a stamp of the sources it was built from (`scripts/android-ffi-stamp.mjs`); the module's build stops when the library no longer matches it. A release is signed with the Upriv release key, kept outside the repository (`~/.upriv-signing/`) and made by the first release build that finds none, never with the template's debug key. A release holds no INTERNET permission, so Android refuses a network request from any code in it, and none to read or write shared storage or to draw over other apps: the release manifest that `plugins/withReleasePermissions.js` writes removes the ones the template and its libraries declare; debug builds keep them for Metro and its overlays. The services in memory of Expo Go, with their demo vaults, are not in a release's bundle: a release that finds no `libupriv_ffi.so` module says so on the error screen. The app installs on Android 9 (API 28) or newer. **Rejected for mobile:** Tauri Android (experimental) and Flutter (see `ARCHITECTURE.md` ADR-02–04).

**The phone's settings change while Upriv is open:** a change of the letter size, the display size, bold text, the language, or the light or dark mode updates the screen in place, so the files not saved yet and the open windows stay (`plugins/withActivityConfigChanges.js` lists what Android would otherwise start the screen over for). Every text is measured again when the letter size or the display size changes: `Text` and `AppTextInput` of `components/ui` are the only texts and fields of the app (a lint rule refuses React Native's own), and the native module tells them each change (`TextMetrics.kt`, `lib/textMetrics.ts`). The code editor then starts again from what was typed, with the same caret.

**Shared with desktop:** `dev/apps/shared/` (`@upriv/shared` — types, services, locale catalogs) — not the same JSX/DOM as `dev/apps/desktop/src/`.

### 9.2 Android — overview

Android **does not** run HD binaries like desktop. Model is:

1. **APK**, from wherever the person keeps it → user **installs** once.
2. Installed app **binds** the data folder via **SAF** (a persistable grant on a picked tree, or Default's Documents grant).
3. Vault layout **identical** to desktop: `.upriv/…` at the data folder's root. A plain-text vault's unlocked folder is `upriv-unlocked/{vault_id}` inside a row's tree, or beside the data folder.
4. File editing is the **in-app file manager** (RAM only for `encrypted`). **Open in system files** is an extra action, not the editor.

**Decision (ADR):** a plain-text vault's unlocked folder stays **on a picked tree (OTG, SD card, another app's folder)**, not an internal-only cache, for desktop parity and folder Intents.

### 9.3 Android — installation and HD package

| Item | Behavior |
|------|----------|
| `Upriv.apk` | Installation artifact, kept anywhere outside `.upriv/`; tap opens Package Installer |
| Folder with “extracted” APK on HD | **Not supported** — Android does not run app as loose `dex`/`lib` folder on OTG |
| After install | The APK is no longer needed; app lives in system launcher |
| `.7z` | Packed in process by `upriv-core`. The app does not extract `7zz` into cache |

### 9.4 Android — SAF and vault identification

**First run (bind vault):**

```text
Upriv (installed)
  → Setup with the data folder list (Default: Documents/Upriv)
  → Default: confirm Documents once (with none on the phone, as on a new Android 9: make it on that screen first), or Add folder: ACTION_OPEN_DOCUMENT_TREE
  → takePersistableUriPermission(uri, READ|WRITE)
  → the selected tree is mounted, with no look at its drive (mountSafRoot); Rust addresses it as /upriv-saf-root
  → the apply asks, off the JS thread, whether it answers and can hold vaults (checkSafRoot)
  → the apply runs the rule (§3.5.3) and binds /upriv-saf-root to the folder it landed on (rebind)
  → the list in the app home (.upriv-data-folders.toml) stores the row's content:// address
```

**Discovery:** vaults live under the data folder's `.upriv/vaults/`. Do not use absolute path `/storage/XXXX-XXXX/...` as source of truth. A row's `content://` address (its tree, or the document address of its Upriv folder inside it) lives in the list file or a list in `app_settings.toml` / `vault_settings.toml`, and is read only on this phone. Android 9 names Documents as a storage of its own (`home:`, its Upriv folder `home:Upriv`), and newer ones as a folder of the phone's storage (`primary:Documents`): both are Default's grant, and paths compare as the one folder they are (contract `folder-path-cases.json`). Android 10 and older opens its folder and file screens on Recent, which can be empty, and leaves the phone's storage out of their menu, so every one asks to open on that storage there (`pickerOpensAt`: `pickPhoneFolder`, and `pickPhoneFiles` for a new vault from a file and for Import files).

**Abstraction in `upriv-core`:** `host_fs`. Desktop paths use `std::fs`. A picked Android folder is a `content://` tree. Rust addresses the data folder as `/upriv-saf-root` and every other mounted tree as `/upriv-saf-tree/<key>` (§3.5.4). `host_fs` sends each prefix to its mounted `SafTreeFs` bridge, which opens documents on the grant and returns detached file descriptors. The logical path is not created on disk. Do not copy a vault into `filesDir` or OS temp to fake a mount.

**Writes on the bridge:** every rewrite of an existing file (settings, `state.json`, persistence) is a temp file, `fsync`, then rename onto the name — the live file is never truncated in place. DocumentsContract cannot rename onto an existing name, so `SafFs` renames the old document to `<name>.<unix-ms>.replacing`, renames the temp onto `<name>`, then deletes the aside copy. If the drive is pulled or the app stops between those renames, the next lookup of `<name>` renames the newest aside copy back. An aside copy beside a `<name>` that is in place is one the replace did not get to delete (the app stopped first, or the delete failed): the next listing of its folder deletes it. A rename into another folder whose name changes takes the new name in its own folder first, when that folder does not hold it, then moves: the provider moves a document under the name it has, and refuses a folder that already holds that name. The provider numbers a name that is taken (`c (1).zip`) and answers success, so `SafFs` reads the name after each rename and each create: a renamed or moved document goes back to where it was and the rename answers `already_exists`, and a new document under another name is deleted. Android 9's provider renames the document and then throws: when nothing has the old name, what has the new one is that document, since every rename starts from a free name. Directory `fsync` is not available through the bridge.

**Lookups on the bridge:** `SafFs` remembers each document a lookup found or the bridge made, by path. When an operation on a tree that still answers fails as missing or with `other`, it forgets them all and runs an operation that only reads (a stat, a listing, an open with no write or create) once more, so a file or folder moved or deleted outside Upriv reads as missing, and cases B and C of the mid-session rules hold on the phone. A folder that is there but fails to list, or that lists two documents under one name, is an error for every name a lookup does not find in it, never a missing file, so nothing is created in place of a file the provider did not show.

**Unplugged drive:** a removed volume answers every lookup as a miss. When an operation misses and the tree's own root document no longer answers, the bridge reports `unavailable`. `host_fs` maps that to `NotConnected` with a bridge-only marker: for the data folder RPC returns `data_folder_unreachable` (not `data_folder_not_found`), and for any other tree it is that folder's failure, so the walk goes on to the next. A data folder row whose tree does not answer at launch (its drive is away, or its grant is gone) is `choice_failed`, and the Gate shows the list while the search runs (§3.5.3). The grant and the list are kept, so the row works again once its drive is back.

**Picked folders:** Export data folder, the vault export, and the backup export write straight into a folder the user picks with `ACTION_OPEN_DOCUMENT_TREE`, and an import into a vault reads the folders and files the person picked, each mounted on the same tree table as the rows (`pickedTrees.ts`, `withPickedFolder`, `withPickedItems`) at its own root. A picked file's root is the file itself (`PickedDocument.kt`): the bridge answers its size and date and opens it for reading, and refuses everything else. Nothing is copied into app storage. A provider may hand a file out through a pipe, as one in the cloud; one that ends before the size the provider gave is left out as unreadable, never kept cut. `host_fs` keeps trees apart: a rename between two of them is refused. Core refuses an export into a picked tree whose address has a `.upriv` segment. The tree stays mounted until `job_status` reports that job ended, so a timed-out call still lets core remove an export's `.upriv-part`. Each field that keeps a picked folder (Export data folder, the vault `.zip`, the vault `.7z`, the backup export) holds its grant (`PickedFolderGrants`, never the data folder's), so the folder stays for the next export, also after its window closes. The import window holds the folders it shows, and the vault list holds the import's folders from Import until that import ends or its blocked items are answered. A picked file has no grant to hold: Android keeps its access while the app runs, and its mount goes with the import. The import sends each root as an item's `path` and its picker's name as `name`, since a root ends in a key. A tree's mount and grant go once nothing holds it, no job reaches it, and no row of this phone names it. An export folder that stops answering fails the export as `io_error`; only the data folder answers `data_folder_unreachable`.

**Folders typed on another device:** another device may add or edit this phone's row by typing a folder inside the phone's own storage, saved as that storage's tree address, or by pasting an address. The phone holds no grant for it, so the row fails here as a folder with no permission (the walk passes over it) and shows Confirm while no persisted read/write grant covers its tree (`safHasGrant`, separate from whether the volume answers: a granted drive that is away keeps its ordinary status). Confirm opens the picker there (`EXTRA_INITIAL_URI`); the same tree takes the grant and the row joins the draft, a different one asks once before it replaces the row, and a cancel leaves the row and its grants as they were. A memory card or USB drive has an id another device cannot know, so it is picked here.

**Who reports `unreachable`:** only a phone's folder status, when the persistable grant is held and the volume does not answer. The shared status and the reconnect copy are not Android-only: iOS security-scoped bookmarks (§9.11) return the same status when the bookmark is still valid and the volume is gone. Desktop status does not return it: a missing path cannot be told from a deleted folder, so it is `missing`.

### 9.5 Android — open session (no FUSE)

Same vault body as desktop: rest is `vaults/<id>/store/`. There is **no** OS mount and **no** extract of ciphertext as a plaintext tree to a folder.

| State | Plaintext | `store/` |
|-------|-----------|-------------|
| CLOSED | none | present |
| OPEN | in-app file manager buffers (RAM) only | live ciphertext |
| `plain_text` OPEN | real unlocked folder in a picked tree via SAF (warned) | live ciphertext; wipe that folder on close |

**open (Android):** unlock session against `vault.header`; browse/edit via in-app file manager (or the `plain_text` unlocked folder). Never copy the vault into `filesDir` / OS temp to fake a mount (SECURITY-PLAINTEXT).

**PDF view (Android):** `UprivPdfView` (`modules/upriv-core`) is an Android WebView that loads the viewer page from the APK's assets (`pdf-viewer/`, built by `npm run build:pdf-viewer` with Vite from `apps/mobile/pdf-viewer/` and the shared viewer core) through `WebViewAssetLoader` at `https://appassets.androidplatform.net`. File and content access are off, there is no cache or DOM storage, Safe Browsing is off, every other request is answered 403, and every navigation is refused; the page carries its CSP and turns off DNS prefetch as `<meta>` tags; a render process that dies ends the view and the tab says the PDF cannot be shown, and the app stays. The page needs a WebView of Chromium 119 or newer (`MIN_CHROMIUM`, read from its user agent), which the phone's app store keeps up to date; on an older one, and on one where the page cannot start, the tab says to update Android System WebView and Chrome (`onFailed` with `unsupported`). On a phone whose WebView is off or missing none can be built: the tab says to turn it on or install it (`missing`), and the rest of the app needs none. The page reaches Kotlin only through androidx.webkit's message listener (`uprivPdf`), which only that origin's main frame can use: it asks for a range of the one file the view was given (`offset`, `length`), and Kotlin reads it from core (`vault_fs_read_range` on the read lane) and answers base64. A link the page chose arrives as a `link` event, and Kotlin passes it to the vault link handler only when its scheme is `http`, `https`, or `mailto` and it holds no user info. The page names no path and reaches no other method, and the bytes never pass through the RN JS thread or a file. The view's props are the vault, the path, and what the page opens with (`options`: size, page, zoom, page label); its events are `onDocument`, `onPage`, `onZoom`, `onPassword`, and `onFailed`, and `goToPage`, `setZoom`, and `submitPassword` are its commands, so the PDF's password is never a prop React keeps. Destroying the view ends the page and what pdf.js held. The module's build stops when the page is missing.

**Media view (Android):** `UprivMediaView` (its own module, `UprivMediaModule`, since an Expo module exports one view) plays an audio or video tab with Media3 (`androidx.media3` 1.5.1: ExoPlayer and `PlayerView`, no session module). Its data source (`VaultRangeDataSource`) reads the one file the view was given from core (`vault_fs_read_range` on the read lane, 1 MiB at a time) into one buffer, wiped before each read and when the source closes; a read the player lets go of (a seek, a release) ends unread. The player knows the stream by `upriv-media://stream/file.<ext>`, which names no file or folder; it buffers 15 to 20 s ahead within `MEDIA_STREAM_RAM_BYTES` (32 MiB), retries no read (every failure is the file's or the vault's), holds no wake lock, sends nothing to the platform's playback metrics (`setUsePlatformDiagnostics(false)`), takes audio focus, and pauses when headphones are unplugged. Nothing reaches a media session, a notification, or a service, so the lock screen, the notifications, and the system's media controls show nothing. It pauses when its file manager is hidden (`active`), and every player pauses when the activity leaves the foreground (`OnActivityEntersBackground`). The screen stays on while it plays. A video fills the screen in a dialog of its own (`enterFullscreen`, from the path bar; its button or Back leaves, and so do hiding the file manager, an error, and `exitFullscreen` when an auto-close notice comes), with the system bars hidden. Its props are the vault, the path, the size, the kind (`video`, `audio`), the second it starts at, and `active`; its events are `onReady`, `onPlayingChange`, `onPosition` (each second while it plays, and on a seek), `onNoPicture` (a video with no video track, which goes on in the audio layout), and `onFailed` (`read_failed` for Media3's I/O errors, `unsupported` otherwise). Destroying the view releases the player with its decoders and what they buffered. No byte of the file passes through the RN JS thread or a file.

**Recent apps (Android):** `UprivCorePackage` turns off the activity's recent-apps picture from Android 13 (`setRecentsScreenshotEnabled(false)`), so the app switcher shows no file or vault. Screenshots and screen recording stay allowed; earlier Android has only `FLAG_SECURE`, which would block them too, so its app switcher keeps the picture. An image's full screen hides the system bars through `setSystemBarsHidden` on the module.

**In-app file manager context menu (mobile vs desktop):** row ⋯ on mobile / right-click on desktop share the same actions (Save on a file with unsaved changes, Save all ({count}) on a folder or the root while files under it are unsaved (`dirtyPathsUnder`), new file/folder, rename, copy path, open in system files, delete in red) except **Open in terminal** — **desktop only** — and **Select**, which opens the phone's selection mode. On desktop Open in terminal waits under the menu's More options, as Refresh and Hide explorer do on the root; a group's menu shows all it has. Escape closes that menu alone, and the file manager stays as it is. The tab menu holds Save on an unsaved tab and Save all ({count}) while 2 or more tabs are unsaved; each Save runs the same save as Ctrl+S. Phones have no useful “open folder in terminal” target; keep the action off the React Native menu. Show in unlocked folder selects a file in the system's file manager and opens a folder as itself; on macOS a folder whose name has an extension (an `.app`, a `.prefPane`) is selected as a file is, since opening it would run or install it. Show in unlocked folder and Open in terminal show only when the vault has a real OS folder: when the file manager opens it calls `vault_fs_os_path` on `/`, which answers `ready`, `attaching` (desktop asks again until the attach ends), or `none` with why, which hides both items. That covers the switch off, a mount that failed, and a phone's encrypted vault.

**Plain-text folder in the file manager:** with `plain_files = "chosen"`, `vault_fs_list` and `vault_fs_search` mark each entry `inFolder`, and each folder, the listed one included, `presence`: `all` / `some` / `none`, which core counts over the files under it (a folder with none takes its own mark; the root with none has no presence). `useTreeFolderPresence` reads those marks by path from the loaded tree and the search results. The menu offers **Send to folder** (`vault_plain_send`) while something is missing there and **Remove from folder** (`vault_plain_unsend`) while something is there, and hides the open-in-OS items for a path the folder does not hold. Rows the folder holds carry the `plaintext` mark. The sync thread writes sent files after the call returns and other apps change the folder, so `useTreeFolderPresence` reads `vault_fs_revision` every 2 s for such a vault only. A file changed in the last moments stays in the folder and is reported as `kept`. A whole-vault tree has no marks, no folder actions, and no poll.

**Plain-text folder sync.** A pass compares the store and the folder with what the last pass left on both sides and carries each change across (`vault/plain/sync.rs`). One runs once the folder is quiet for 3 s after a change there (or 30 s after the first of a steady stream), shortly after the app changes the store, every two minutes in any case, and on close. A file written in the last 2 s may still be in the making, so a pass leaves it and another one comes for it. `upriv-daemon` tells a change under the folder (`plain_watch.rs`): inotify on Linux, `FindFirstChangeNotificationW` on Windows, which hold nothing of the folder once the vault's watch ends. Where nothing tells it (some network folders, macOS, a phone), the two-minute pass finds it. Only what another app did may change the vault, so a copy counts as proof of the person's work only under these rules:

- **Its mark first.** The marker (`.upriv-plain`) is on the disk before the first file goes in. An unlock takes a folder that is missing, empty, or holds nothing but the sync's temporary files (`.upriv-plain-tmp-…`), which an unlock cut off before its marker was in leaves: it wipes them. The marker holds the vault's id and its content identity, so a folder of the same name that a vault of another data folder wrote is never taken for a leftover of this one: with no record of it here, both have to match. That folder refuses the unlock (`plain_destination_invalid`, `reason` `another_vault`, whose text says to close the other vault or choose another folder), as anything else with no marker of this vault does.
- **Written and on the drive.** A copy counts once the drive said it holds it: at the end of the pass, with every copy under its final name, each new one and the folders that name them are flushed. Until then the next pass writes it again, whatever is there, and an edit found in its place is saved under a conflict name.
- **The same folder.** The folder is held open while its vault is. Once its drive was away or its path leads to another folder, no pass reads or writes it until the next unlock, its record stays, and the close reports `folderMissing`. The app says so once.
- **Out of its name before its bytes go.** A copy Upriv removes (a delete in the file manager, Remove from folder, a new version of the file) first takes a temporary name no pass reads, then is overwritten and unlinked under it. A folder or a program that refuses the rename leaves the copy whole, so overwritten bytes never count as an edit. One that stays under the temporary name goes with the close.
- **Its name.** A file whose name ends in a dot or a space, which Windows hides from most apps, is saved and leaves the folder like any other (exact paths, §3.5.1).
- **Whole.** A copy with zeros where the vault could not read its file never replaces or deletes that file: an edit of it is saved under a conflict name.
- **Its bytes.** A copy whose date, number, or permissions changed and whose size did not is compared before it is saved, so a new date alone changes nothing.
- **A pass that fails ends alone.** The next one looks at both sides again. What a pass read into the vault and could not seal (a full disk) stays in the session with the blobs it replaces listed as released, and the next pass seals it.
- **A loss of most of the folder waits for the person.** When more than half of the files the folder held are gone or empty at once, the vault keeps every file and the pass holds those copies. A copy that only got shorter is held too when at least 5 files, and more than half, went that way. Fewer than that is the person's own work: a copy that is gone deletes its file, and an empty or shorter one is saved.

`vault_plain_status` answers the held copies (`heldRemoved`, `heldShrunk`: how many, and the first paths) and the last pass (`last`, with `folderMissing`). While a plain-text vault is open the app asks it every 20 s (`usePlainFolderWatch`) and opens a window that lists them, one vault at a time: **Put them back** writes the vault's files into the folder again and keeps what is left of a shorter copy beside its file under a conflict name; **Do the same in the vault** deletes or shortens them there too. Closing the window puts them back. `vault_plain_held_answer` (`{ id, apply }`) takes the answer for the exact loss the window showed: a copy that changed again is asked about again. It fails with `plain_folder_lost` once the folder was away or replaced. A close with no answer keeps the vault's files, saves what is left of a shorter copy under a conflict name, and counts them (`held`). The close's toast says first what happened to the folder (files not wiped, a folder out of reach, copies the vault kept), then what happened to its backup, in one message (`closeToast`). A session in which other apps changed most of the files, or left one empty, makes its close move the newest backup to `saves/` first (`backupPinned`), so rotation cannot delete the copy from before.

**What the system keeps of a plain-text folder** (`vault/plain/residue.rs`, `vault/plain/explorer_previews.rs`). While the vault is open: `.nomedia` keeps Android's media scanner, which makes the previews there, and Linux desktop search out. On Linux the previews are overwritten as for a mount (§2.4). On Windows each file Upriv writes is marked `FILE_ATTRIBUTE_NOT_CONTENT_INDEXED` and `FILE_ATTRIBUTE_OFFLINE`: Explorer shows its icon and draws no preview of it, or of a folder with it inside, an app opens it as any other, and a copy taken out does not keep the offline mark. What another app saves there has no mark, and FAT and exFAT hold none, so Explorer may put a preview in `%LocalAppData%\Microsoft\Windows\Explorer\thumbcache_*.db`, where it outlives the file. An entry there names no path. Its number is made from the drive, the file's number, its extension, and its write time. The drive counts as its GUID; on a network folder, as the serial number and the label when a letter leads there, and as nothing by its network path. A folder of a FAT or exFAT drive has a number of its own, a CRC of the drive's label, its serial number, and the folder's path. Each pass, and the wipe itself, notes the numbers of the files and folders it sees, with nothing asked of Explorer. A folder is noted by each write time it may have shown (when it was made, when each thing in it was made, and its last one), since Explorer reads that time from a listing NTFS brings up to date late. After the close, the picture of each entry with one of those numbers is overwritten in place and flushed; the databases stay, and so do all other entries. A layout Upriv does not know is left alone. Trash and Recycle Bin items that came from the folder are wiped, and on Linux its recent-file entries are dropped. All of it runs on threads no close waits for (`trace_cleanup.rs`), after a leftover folder is removed too.

**Files that cannot be read in the file manager:** `vault_fs_list` gives a file that cannot be read in full its `problem` (§7.1), and every answer counts them in the whole vault (`problems`). While the count is above 0, `useExplorerProblems` asks `vault_fs_problems` for their paths once per tree revision, and `treeFileProblems` collects those files and the folders above them. Their rows carry the `warning` mark, in the recovery color; a folder above one carries it dimmed. While any exists, a bar above the tree counts them and **Show** turns the explorer into those files and their folders (`fileProblemRows`, laid out from their paths, which opens the folders in the saved layout so they stay easy to find); **Show all files** or opening the search bar ends it, and so does the last mark going away (`useExplorerProblems`). The editor shows such a file as a notice, not a failed read: what is wrong, a hint that a backup from before may still hold it (a new vault from it, in Backups), and **Delete**; a tab that read the file in full shows it, and the tree is fetched again since core cleared the mark (`editorFileProblem`, `treeMarkBehindRead`). A read that finds a new problem fetches the revision and shows no toast, so the mark appears at once.

**Files the viewer cannot hold:** the first read of a tab asks `vault_fs_preview_fits` with the tab's kind (`text`, `image`, `pdf`, `media`), which answers the file's `size` and `stamp` too (its storage tag: the same stamp, the same bytes): core wants 4 bytes of free RAM per byte of a text or an image, 1 byte per byte of a PDF (pdf.js holds one buffer of the file's length), and `MEDIA_STREAM_RAM_BYTES` (32 MiB, the player's window) for audio or video whatever its size, plus 64 MiB left for the system (`/proc/meminfo` on Linux and Android, the system count on macOS and iOS, `GlobalMemoryStatusEx` on Windows; a system that reports nothing gets the read). No room, or a text or an image over `VAULT_FS_PREVIEW_MAX_BYTES`, is the tab state `too_large`. A tab already showing text is not asked again, so low RAM cannot take its text away. A PDF, audio, or video tab is asked on each read, for its stamp, and keeps showing whatever free RAM says once it shows. Reading the same bytes from the folder would hold as much RAM, so the fallback is another app: `useFolderFallback` sends a file the person opened (not a restored tab) to the folder, and the notice offers **Send to folder** or **Show in unlocked folder** by what the folder holds. `plain_send` still refuses a file the drive has no room for.

**Explorer tree on demand (desktop + mobile):** the explorer never holds the whole tree. `vault_fs_list` takes the folders it shows (`paths`: `/` and each expanded folder whose ancestors are expanded, `shownFolderPaths`) and answers each one's direct children from one snapshot of the index, a folder gone or a file as `null`, with the tree revision and the vault's count of files that cannot be read. A child folder that holds nothing the explorer shows is marked `empty`, from the same pass, and arrives loaded with no children, so opening it waits for nothing. `useVaultFileTree` keeps that partial tree: a folder with `children` is listed, one without is not. A folder that comes into view is listed with the others that came with it in one call; one that leaves it (collapsed, or under a collapsed one) lets go of what it held (`dropUnloaded`); each tree revision lists every shown folder again in one call (`applyFolderListings` keeps what an open child folder holds). Each folder keeps its newest request, and an answer to an older one is dropped. An expanded folder not listed yet holds a one-row skeleton under it, as tall as a row, so the rows that land take its place without moving anything; one whose listing failed says so with Retry. A folder known to be empty stays loaded when it collapses; only the root's first listing holds the explorer's skeleton. Nothing in the UI adds a child to a folder that is not listed (`addChild`, `ensureNodeAtPath`). A rename checks its name against its folder's listing; an import lists the folders it may land in first (`importPlanFolders`) so its rows carry the names core picks.

**Explorer search (desktop + mobile, both storage modes):** the search button follows the Explorer label, apart from the four actions, and opens and closes the bar (`explorerSearchOpen`). The bar sits under that row; where the explorer is so narrow that the actions wrap, it sits right under the label, above them. The bar starts closed. Each vault's layout keeps the bar and the query (`explorer_search_open`, `explorer_search_query`), so both come back after the vault closes and reopens. Opening the bar from a button (this one, or Find files in the empty editor, which also shows a hidden explorer) puts the cursor in the field (`useExplorerSearch`), which on a phone opens the keyboard; a bar restored with the layout leaves focus alone, so a phone keeps its keyboard down. Core runs the search (`vault_fs_search`, `useExplorerSearchResults`): the entries whose name holds the query, in any case, under the folders that lead to them, the first 2,000 matches in explorer order (`SEARCH_MATCH_LIMIT`; past it a line under the results says more match and to type more). The rule lives only in core, with its cases in `tree-search-cases.json`. `searchResultRows` lays the answer out open, plus the entry being renamed, so a new file that does not match can still be named. A folder in the results collapses and opens with a click, for that search only: `useSearchCollapsedFolders` holds it in the explorer's own memory, so it never touches `expandedPaths` or the layout file, and a new query, another vault, or a new mount opens every folder again. It asks core `EXPLORER_SEARCH_DELAY_MS` (150 ms) after the last key and again on each tree revision; the last answer stays on screen until the next lands, and one for an older query is dropped. The query filters the explorer whether the bar is open or closed: with the bar closed the button turns the accent color and its label says the search is on. Only clearing the text ends the search. On desktop Escape clears the query, then closes the bar.

**Explorer selection / dirty cues (desktop + mobile):** the active editor file stays highlighted in the tree with a soft square on-surface wash (~6%, weaker than hover); hover uses `surface-container-highest`. Unsaved editable drafts show a small white dot after the file name (tabs and explorer). Session icon colors (RAM-only): **created** this session (create/import) → `vault-status-open` (green); **modified** (save/rename/move/dirty of an existing path) → accent. Folders inherit from descendants with **created outranking modified** (VS Code-style). A created file that is later edited stays green.

**Group selection (desktop + mobile):** several rows are selected together (`selectedPaths`, in the order they joined, with `selectionAnchor`), in RAM only: never in `.upriv-workspace.json`; the group follows renames and moves and drops deleted paths. On desktop, as in VS Code: a click selects one row and opens or toggles it; Ctrl/⌘+click toggles one row without opening it; Shift+click selects the range from the anchor over the rows on screen (`rangeBetween`), Ctrl/⌘+Shift+click adds it; ↑/↓ move the focused row and select it alone, Shift+↑/↓ extend the range; Ctrl/⌘+A selects every row that can be selected (`selectableRowPaths`); Esc keeps only the focused row; Delete asks to delete what is selected. The root, rows of an import still landing, queue slots, placeholders, and status rows are never selected. A right-click on a row of a group of 2 or more opens the group's menu (Save all, Send to folder / Remove from folder of a plain-text vault of chosen files, Copy paths, Delete ({count})); on any other row it selects only that row and opens its own menu. Group actions take the top-most paths (`topMostPaths`, `pathsActedOn`): a selected row under a selected folder is dropped. The phone has a selection mode: Select in a row's ⋯ menu enters it with that row selected; rows show a checkbox and a tap toggles one, the chevron still expands, and there is no ⋯ menu or double-tap menu meanwhile. Holding a row and dragging moves it, with the whole group when it is part of it; held and released in place it toggles, as a tap does. One bar at the foot of the explorer holds select all, the count, and an icon each for Save all, Send to folder / Remove from folder, Delete, and leaving the mode (X). Android Back, unchecking the last row, and a move of the group leave it. A delete ends the selection the moment it is confirmed, on desktop too, and the tabs of its files close only once they are deleted. A group's delete is one job (`vault_fs_delete` with `paths`), one seal, and one release batch; its question names the first `DELETE_NAMES_SHOWN` (10) items and counts the rest (`deleteTargetsBody`).

**Explorer move (desktop + mobile):** drag a file/folder onto a folder (or empty explorer area → root) to move it. Desktop uses HTML5 DnD; mobile uses long-press (~450ms) then pan, and every row that moves is dimmed. On mobile the explorer owns the gesture once the press lands and keeps the drag in its own state, so a row drawing again cannot strand a drag, and a new touch ends one whose finish never arrived. A press that never moved, and a drop on the folder the item is already in, move nothing. Reject self/descendant targets. Dragging a row of the selected group moves the whole group; any other row moves alone. Either is one `vault_fs_move` (`fromPaths`), one seal: core checks every item before it changes anything, refuses the whole move with the first problem, and answers where each top-most item went (`moved`: `{ from, to }`), which the session remaps as a rename does.

**PDF tabs (desktop + mobile):** a `.pdf` opens in a tab as pages, read by range in RAM: pdf.js (`pdfjs-dist`, pinned exact, its legacy build) in one viewer core both platforms share (`@upriv/shared/pdf-viewer`, `createPdfViewer`). The tab keeps only the file's size and stamp (`TabContent` state `ranged`, as an audio or video tab does), never its bytes, and the viewer opens the document again when either changes. pdf.js asks for ranges through `PDFDataRangeTransport` with `disableAutoFetch` and `disableStream`, so only what the pages shown need is read; each request is answered as one chunk from reads of `PDF_RANGE_BYTES` (1 MiB, whole store chunks) aligned to it (`alignedRanges`, `readCoveringRange`), and the 8 MiB preview cap does not apply. pdf.js runs with its WebAssembly decoders off, no XFA, no scripts, and no annotation layer (forms are not filled). The viewer draws each drawn page's links itself, above its text, placed in shares of the page: a link to a page of the PDF scrolls there, and a link to a web page or an email address that passes `markdownLinkHref` (`http`, `https`, `mailto`) goes to the system's browser or mail app (desktop through the isolated preload, Android through `UprivPdfView`, both subject to the same link warning); any other link does nothing. Its worker, CMaps, and standard fonts are served at `pdfjs/` beside the page (`apps/shared/vite/pdfjsAssets.mjs`, in the desktop renderer and in the phone's viewer page), where the desktop production CSP allows them; on a `file://` page pdf.js starts its worker from a `blob:` module that imports the worker file, the one `blob:` the CSP allows (`worker-src`). Pages sit in one scroll, each holding its place at its size; a page within one view's height of the view is drawn (canvas at the device pixel ratio, at most 2^24 pixels, and pdf.js's text layer for selection and copy), and one farther than three views lets go of what was drawn. The path bar holds page {page} of {count} (a field), zoom − and + (`stepPdfZoom`), the zoom shown, and Fit width; Ctrl+wheel (desktop) and a pinch (phone, drawn again when it ends) zoom around the pointer or the fingers. Each PDF's page and zoom are kept per file (`pdf_page`, `pdf_zoom`: `fit` or a scale between 0.25 and 4; anything else reads as page 1 and fit). A PDF with its own password asks for it in the pane; a wrong one says so under the field; it goes to pdf.js only and lasts while the tab shows. A range that cannot be read is the tab's failed read (an unreadable file reads the tree again and shows its notice); a file pdf.js cannot read says so, with Send to folder or Show in unlocked folder when the vault has the folder. Desktop loads the viewer the first time a PDF shows (its own chunk). The phone draws it in the native view `UprivPdfView` (PDF view (Android), above); Expo Go has none and shows the no-preview notice.

**Image tabs (desktop + mobile):** an image is read whole into RAM by range, within the preview cap and the RAM check, and shown from a `data:` URL, never a file; on the phone React Native's image pipeline (Fresco) decodes it, downsampled to at most 2048 px on its longer side, and keeps no `data:` image in its disk cache. It opens whole (Fit, never above 100%: `imageFitScale`) and zooms from Fit up to 8× (`IMAGE_ZOOM_MAX`, `clampImageZoom`, `stepImageZoom`). The path bar holds zoom − and +, the zoom shown, Fit (a second press goes back to the zoom before), and full screen. Ctrl/⌘+wheel (desktop) and a pinch (phone) zoom around the pointer or the fingers (`anchoredImageScroll` on desktop, `placeImage` on the phone), a drag moves a zoomed image within its edges, and a double-click or double tap goes from Fit to a close-up at that point (`imageCloseUpScale`) and back. Full screen holds the image with its controls: on desktop the image area's own `requestFullscreen` (`useElementFullscreen`; Esc leaves), on the phone an overlay above the file manager (`ImageFullscreenProvider`) with the system bars hidden, where Back leaves and a tap shows or hides its bar. Full screen ends when the tab goes, when its file manager is hidden, and when an auto-close notice comes (`leaveFullscreen`). The zoom is not kept: a tab opened again starts at Fit.

**Audio and video tabs (desktop + mobile):** a file is `video` (`.mp4`, `.m4v`, `.mov`, `.mkv`, `.webm`, `.avi`, `.3gp`) or `audio` (`.mp3`, `.m4a`, `.m4b`, `.aac`, `.flac`, `.wav`, `.ogg`, `.oga`, `.opus`, `.weba`) by its extension (`VIDEO_EXTENSIONS`, `AUDIO_EXTENSIONS`, `isMediaLanguage`); `.wmv`, `.flv`, `.mpeg`, `.mpg`, `.wma`, and `.ogv` stay binary files. The tab keeps only the file's size and stamp (`TabContent` state `ranged`); the player reads the file by range into RAM as it plays, with no file, cache, or download, and the preview cap does not apply. On desktop Electron main serves the file at `upriv-media://stream/<token>` (`apps/electron/src/mediaStream.ts`): `media_stream_open` (`{ id, path }` → `{ token, url }`, shell-only) takes the file's size from core (`vault_fs_preview_fits`, kind `media`) and makes a token of 32 random bytes, the only key to that file; each request is answered by range (one range, `206` with `Content-Range`, `Cache-Control: no-store`) from reads of `MEDIA_PULL_BYTES` (1 MiB) through `vault_fs_read_range`, never past that size. The scheme is registered standard, secure, and streaming, with no `fetch()` and no CORS; the production CSP allows media from it only (`media-src upriv-media:`); a download of a stream never starts (`will-download`). A token goes when its tab closes or reads another version of the file (`media_stream_close`), when its vault's session opens or ends (`vault_open`, `vault_close`, `vault_import_into`, `vault_rebuild`) or the data folder changes, when the window loads again, crashes, or closes, when the daemon exits, and when Upriv quits. Chromium plays it with its own controls (`controlsList="nodownload noremoteplayback"`, no picture-in-picture, no remote playback, `preload="metadata"`, no autoplay), and Electron turns off the media keys and the system's media surfaces (`--disable-features=HardwareMediaKeyHandling,MediaSessionService`: no MPRIS on Linux, no media overlay on Windows). The phone plays it in the native view `UprivMediaView` (Media view (Android), above); Expo Go has none and shows the no-preview notice. A video fills the screen from the path bar's button (desktop: the element's `requestFullscreen`, which Chromium's own control also offers, and Esc leaves). Audio, and a video with no picture (no video track: `videoWidth` 0 on desktop, `onNoPicture` on the phone), play in a compact layout under the file's name; a video with no picture says so, with Send to folder or Show in unlocked folder when the vault has the folder. Each audio or video file goes on where it was, in the same session or a later one (`useMediaPositions`). While its tab is open, where the player is stays in RAM with the file's stamp, so a file that changed since starts at the start; the workspace keeps it per file in whole seconds (`media_position`; anything but a whole number past the start reads as the start), put there each 10 s the player moves (`MEDIA_POSITION_SAVE_STEP_SECONDS`, what a quit or a crash can lose), at the start once the file ended, on a pause, when its player goes (another tab, a closed tab), and right before a dismiss or a close writes the layout (`handleLayoutFlush`). A tab with nothing in RAM starts where the workspace has its file, and a position past the file's end starts at the start. Only a file the workspace knows (an open tab, or one it holds a state for) is saved, so a file renamed or deleted under its player never comes back under its old path. Playback pauses when its file manager is hidden (`active`), which also ends its full screen, and when the tab closes, and counts as activity while it plays (§3.2.5). A file the player cannot decode says so, with the same two actions, and Upriv opens no other player; a read that fails is the tab's failed read (`mediaFailed` reads the tree again, so a file that cannot be read in full shows its notice); an empty file says it holds nothing to play.

**Hidden blocks in Read (desktop + mobile):** a fenced code block whose info string starts with `*` (`SECRET_FENCE_PREFIX`, `parseFenceInfo`: ```` ```* ```` for an unlabeled block, or ```` ```*label ```` / ```` ```* label ```` for any label; the leading `*` is dropped from the displayed label, and an invalid label still leaves the block hidden) shows one fixed `********` line (`SECRET_FENCE_MASK`) in place of its text, whatever its length, with icon-only Copy on the left and a Show / Hide eye on the right (matching `PasswordInput`; normal fenced blocks show icon-only Copy); Copy, the second click, and a right click copy the real text without showing it. The hidden state is independent of the label name. Shown lasts while the note stays in Read on screen and is never saved. Read's search never looks inside such a block; Code shows and searches it as written. It is a screen mask, not encryption. The welcome `README.md` of a new vault carries two examples: an unlabeled hidden block (```` ```* ````) and a labeled one (```` ```*password ````, localized).

**Copies (desktop + mobile):** every copy Upriv writes itself goes through `upriv-core`'s clipboard tracker (`clipboard.rs`, `ClipboardBridge`), with the system's sensitive mark:
- **Vault file manager copies** go through `vault_fs_clipboard_write` (`{ id, text }` → `null`; `VaultFileSystemService.copyText` via `copyFromVault`). On desktop that is the tree's Copy path and Copy paths, the preview's Copy, second click, and right click, and every selection copied or cut anywhere in the workspace (the editor, the preview, the PDF page, a search field, a rename): one `onCopy` / `onCut` on the workspace takes a field's selection by its range and anything else's from the page, and cancels the browser's copy; a cut then deletes the selection with `execCommand("delete")`, so Undo brings it back when the copy fails. On the phone it is a row's Copy path and the preview's Copy and double tap.
- **Password field copies** go through `clipboard_write_sensitive` (`{ text }` → `null`; `ClipboardService.copyPassword` via `copySensitivePassword`). Every filled `PasswordInput` (desktop and mobile) shows a Copy button beside Show/Hide; on desktop, copy and cut from the keyboard work whether the field is shown or hidden (a hidden field gets no copy event from the browser, so `PasswordInput` answers its keys), and they also route through `clipboard_write_sensitive` and stop event propagation so it stays on the password path even inside a file manager workspace.

The host bridge writes the text with the system's sensitive mark:
- **Windows** (the daemon, `clipboard-win`): the text with `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory` = 0, `CanUploadToCloudClipboard` = 0, and a format of Upriv's own (`Upriv.CopyId`) holding a random 16-byte copy ID.
- **Linux** (the daemon, `arboard`): the text with the hint clipboard managers read to keep no history (`x-kde-passwordManagerHint`), through Wayland's data-control when the compositor has it, otherwise X11, reached through the `DISPLAY`, `XAUTHORITY`, `WAYLAND_DISPLAY`, and `XDG_RUNTIME_DIR` (where a `WAYLAND_DISPLAY` that is a name has its socket) Electron passes to the daemon. The copy is known by a 32-byte HMAC-SHA256 tag of its text under an ephemeral key of this run; the text is never kept.
- **Android** (`SensitiveClipboard.kt`, set through UniFFI `set_clipboard`): the sensitive extra and a random copy ID in the clip's description. Samsung's keyboard keeps a marked copy in its own history, which no app can clear: Help and, on Android, App settings → Passwords say how to delete it there.

A single process-wide tracker (`TRACKER` in `clipboard.rs`) holds the active `ClipMark` (zeroized on drop; never the copied text) and runs a lightweight background wake thread (`upriv-clipboard-timer`) only while an entry with a deadline is active. Each new sensitive copy replaces the prior tracked mark:
- **Vault copies** read the vault's `[clipboard]` settings (`enabled`, default `true`; `clear_minutes`, default `2`, clamped `1..=1440`). When `enabled` is true, the copy clears automatically after `clear_minutes`. Saving `[clipboard]` settings updates an open vault's active deadline immediately (`reconfigure_for_vault`). Disabling `[clipboard]` turns off only the timer; closing the vault's session by any path (Close, Close now, quit, lost data folder) always clears its copy (`ClipHold` drops and calls `clear_for_vault`).
- **Password copies** always clear automatically after `[passwords].clipboard_clear_seconds` (`10..=600` s, default `120` s; saving `[passwords]` updates any active password timer immediately via `reconfigure_password_timer`) and when Upriv quits on desktop (`app_shutdown` calls `clear_on_shutdown`), even when no vault is open.

Elapsed time is measured as `max(monotonic_elapsed, wall_elapsed)` so suspend or hibernation past the deadline triggers clearing immediately on wake. Electron calls `clipboard_check_expired` on `powerMonitor.on("resume")`, and mobile calls it when `AppState` becomes `"active"`. On Android 10+, background apps cannot read the clipboard to match a mark; when a timer fires in the background and `clear_if_current` cannot match it, core retains the expired mark in `expired_pending` and clears it on the next foreground `clipboard_check_expired` if the same copy is still on the clipboard.

Clearing always verifies the clipboard still holds that exact copy before clearing, so a later copy from Upriv or another app stays intact: Windows compares the ID, Linux compares the keyed HMAC tag, and Android compares the ID in `ClipDescription` without reading clipboard text (avoiding paste-access banners for other apps' clips). Clearing runs on a helper thread with at most a 2 s wait (`CLEAR_WAIT`), so Close now and quit stay responsive: while the copy is still Upriv's, the bridge answers immediately, and an unresponsive clipboard holds another app's copy (whose read over Wayland data-control has no timeout). Linux reads through a dedicated clipboard handle so a slow read never blocks the next copy. Request text is a `SecretString`, wiped once written and never logged; clears log `clipboard_cleared` or `clipboard_clear_failed` with the owner (`vault` id or `password`). Where core has no bridge (macOS, Expo Go mocks) it answers `clipboard_unavailable`, and the app copies plainly (`navigator.clipboard`, React Native `Clipboard`). Any other failure surfaces as a failed copy, never an unmarked fallback. Copies the OS makes on its own (press and hold in a phone's editor, a selection in the phone's PDF page) stay as the OS makes them. Help and vault settings document these platform limitations.

**Unsaved drafts (VS Code-style):** switching tabs / opening another file keeps dirty drafts in RAM and does **not** prompt. Prompt only when **closing a dirty tab** or **dismissing the file-manager workspace** with any dirty files. Save in that prompt turns its buttons off at once and keeps it up until the files are written, so nothing can be edited behind it and the close that follows cannot drop a newer change. A save that fails leaves the tab and its draft as they were. A save past `OPERATION_LIMIT_MS` is given up, and a write that lands later closes nothing.

**Closing a vault with drafts or an import (desktop + mobile):** the vault list asks (`VaultClosePrompt`), for one vault or for Close all, and the file manager stays where it is, minimized or not. Unsaved drafts are saved or discarded; a running import keeps the vault open, or Close and cancel stops the files still waiting and closes once the file being written lands. A prompt about an import that ends by itself goes away. When the close starts the file manager goes with it, and the close waits for the layout that dismiss writes. Idle close asks nothing: it saves drafts and waits for the import.

**Explorer → editor:** single-click (desktop) / tap (mobile) a file in the tree opens or activates it in the editor (adds a tab if needed, expands ancestor folders, scrolls the tab into view) — same as VS Code reveal.

**Open tabs in RAM (desktop + mobile):** a file is read when its tab is shown, not when it joins the strip, so opening a tab reads one file. The tab on screen and every unsaved tab stay in RAM. The other tabs keep what was read while their text fits `TAB_CONTENT_CACHE_CHARS` (16 Mi UTF-16 code units, an image counted as its data URL), newest shown first; past that the oldest is dropped and read again when it is shown. A tree change (create, rename, move, delete, import) reads the needed tabs again and keeps the text on screen until the new read lands. A file over the preview cap is not read again until its tab closes.

**Drawing cost (desktop + mobile):** the file-manager sessions live in one store that each part reads by slice (`useFileManagerEntry`, `useFileManagerShell`, `useFileManagerSelector`). A key typed in one vault draws that vault's file manager only: not the vault list, the dock, the row cues, or another vault. Explorer rows draw again only when their own marks change. The desktop explorer draws only the rows in its view and 10 more on each side (`useRowWindow`, `rowWindow`), with room for the rest, so a folder of any size draws a screen of rows; a phone's `FlatList` does the same. The explorer/editor split moves the explorer's own element during a drag and draws once at release. In Code, line numbers and find highlights follow the text when React has time, and the outline reads the note again once typing pauses for `MARKDOWN_OUTLINE_SETTLE_MS` (300 ms). The mobile Code input keeps its own text and starts again from the stored text only when that text changes elsewhere (a read after a tree change, a discard, a task ticked in Read), a key lands as the editor locks for a close, or the input scrolled inside itself (a paste taller than the room under the text; caret and focus come back). That starting text is the input's child, not `defaultValue`: on Android a value prop keeps every earlier revision of the input's native state alive, and dropping that chain after a long edit overflows the native stack (react-native#58020). A hidden copy behind the input, laid out in blocks of 64 lines, gives each line's wrapped rows, so line numbers, highlights, and jumps follow the same wrapping as the input; the input keeps one screen of room under the text, so the last line can scroll to the top. Desktop wrapped line numbers use the same blocks: each line is its own element only within one viewport of the screen, and a block further away is one text node that wraps to the same height.

**Tab switch cost (desktop + mobile):** a tab or tree press marks the tab at once, and the file draws after that frame has painted (`useValueAfterPaint`), so a large file cannot hold back the press. Quick presses settle on the last file. A closed tab's file is left at once. Each file manager window keeps the notes it parsed last (`createMarkdownParser`, `MARKDOWN_PARSER_CACHE_CHARS`), so Read and the outline share one parse and going back to a tab does not parse it again. That text is dropped with the window, like its open tabs. An image is read as base64 and joined from core's chunks straight into its data URL, so its bytes are not decoded in JS only to be encoded again.

**Markdown notes (desktop + mobile):** a new file is a note. Its name field opens with the whole name selected, and takes what the person types as it is: only a name with no extension (`newFileName`: letters, digits, `_`, and `-` after the last dot, with a letter among them) gets `.md`. Enter there puts the cursor in the file's text (`useWriteInNewFile`), on a phone with the keyboard still up; leaving the field in any other way moves no cursor. A row under the tabs shows the open file's path as breadcrumbs that always start with the vault name (for example `Personal › notes › bank.md`). Each name truncates on its own; when the row is too narrow, earlier crumbs give up width first so the file name stays readable. On `.md` tabs that row also holds one switch holding both views, Code (`<>`) and Read (the eye), with the view in use filled; a press anywhere on it goes to the other view. To its right sits an outline button. The outline button shows or hides a sidebar on the right of the note, in both views. A grip on its left edge sizes it like the explorer's (`useOutlineWidthDrag`): the width is kept per file (`markdown_outline_width`, 112–640 px, never more than 60% of the note's row), a file without one draws the default width, and releasing the grip with less than half the minimum left hides the outline and keeps the width it had. On desktop the grip takes arrows (8 px, Shift: 40), Home, and End. It lists the note's top-level headings (not those inside quotes, lists or footnotes) in order, each indented under the nearest shallower heading above it. It scrolls up and down only: a title wider than the sidebar is cut, and its text cannot be selected. Clicking an entry scrolls Read to that heading, or Code to its line (desktop Code also puts the cursor there). The entry stays marked while the view scrolls to it; the mark follows the scroll again once the user scrolls. Notes over the preview size cap show no headings. A note the parser cannot read, one nested more than 100 levels deep (`MARKDOWN_MAX_NESTING`), one with more than 2,000 `*`, `_`, `~`, `[`, and `]` in one paragraph (`MARKDOWN_MAX_MARKS`), or one that would hold the window for more than 4 s, on a phone 30 s (`MARKDOWN_MAX_PARSE_MS`), is shown as source in Read, and the outline says it could not be read. Read or Code (`markdown_view`: `preview` = Read, `source` = Code) and outline open/closed (`markdown_outline_open`) are kept per file under `files` in `.upriv-workspace.json`. A file with no saved choice opens in Read with the outline shown; missing and invalid values use those defaults. A file the user creates opens in Code with the outline hidden. Read draws the current draft (CommonMark plus GFM tables, strikethrough, task lists, autolinks, and footnotes) and does not accept typing. A table's column has one width in every row, as wide as its widest cell. A task checkbox toggles its own `[ ]` / `[x]` in the draft, which marks the file unsaved like an edit in Code; read-only notes keep the checkboxes disabled. Inline code and fenced blocks copy on a second click (desktop) or tap (mobile) on the same value within `MARKDOWN_COPY_DOUBLE_TAP_MS` (500 ms, longer than the explorer's 300 ms double-tap), or with one press on their copy control. A fenced block counts anywhere on its card but on its own buttons, its header and its empty space included. On desktop a right click copies too: the part of that value that is selected, or all of it. Images are not loaded — the alt text is shown. A link opens only when clicked, and only for `http`, `https`, and `mailto`. Raw HTML is shown as text. Code is the existing editor.

**File manager activity (desktop + mobile).** After `LOADING_APPEAR_DELAY_MS`, the explorer shows Importing files with elapsed time and Stop. Overlapping imports share a clock and Stop. Deleting files appears on a separate line above it with its own controls. With the explorer collapsed, both lines sit under the editor tabs.

**Imports into an open vault (desktop + mobile):** a dropped or picked file (an OS path, or a content URI on Android) is listed as soon as its `vault_fs_import_os_file` or content-URI call returns, and the explorer revision moves with it. Its ciphertext, with its recovery record, is already on disk; the sealed index names it at the next seal: 32 staged imports or the pending batch's timer (2 s after the batch began, the same timer as range writes), whichever comes first, yet never sooner after the last seal than nine times as long as that seal took, and never more than five minutes after it (`SEAL_PACE`, `SEAL_PACE_MAX`: this spaces the seals, never the import, which has no time limit); or any other committed change (a rename, a save, the layout file), a flush, or close. Each seal writes the whole index, which grows with every file, so the pace keeps sealing to at most a tenth of an import's time however many files it holds. A range write that joins the batch brings its timer back to its own 2 s. An empty file has no ciphertext and is staged the same way. A crash before that seal leaves those files out of the tree and nothing else: the sealed index is replaced in one step, and open sets aside the ciphertext it does not name, each file named by its own record, for the person to put back where it was, its missing folders made again (§7.1). A folder the import creates (`vault_fs_ensure_folder`) is staged the same way, and the UI asks for each folder once per batch; a phone's content-URI file needs its folder made first, as an OS path does. Core refuses a file whose folder is gone (`vault_path_not_found`), and the folder is not made again: a folder deleted during an import leaves no orphan, and the import drops that folder's files and goes on with the rest. Delete in the file manager takes the item, and any import on its way into it, off the tree at once; its tabs close once core has deleted it, and a failed delete says so and shows the tree core holds. A path already gone counts as deleted. Imports read, encrypt, and flush their ciphertext in parallel outside the session lock: core streams a few files at a time (`in_import_slot`), and each call waits in the vault's line until the group its file is in is on the disk (`CallLine`). The desktop sends up to 64 files of a batch at once when it has the path of each, and 4 when it reads the bytes itself; a phone sends 1 or 2 (`desktopImportsAtOnce`, `phoneImportsAtOnce`). A batch sends its next files once their calls are answered, so after a group the next one waits until as many files are in the line as when that one ended, but no longer than that one took, nor than 1 s. A stop ends that wait, and a lone file has none. Publication checks that the same session still owns the file. An import never replaces a file: it takes the next free name. Large byte imports go through `vault_fs_write_range` and seal as range writes do. A vault created by one core call (a folder path, a `.zip`, a `.7z`) seals in the same waves; a phone creating a vault from picked files imports each one as described here.

**What an import into an open vault cannot take (desktop + mobile):** no item is left out without the person seeing it. On desktop, the listing of a drop (`statDroppedPaths`, Electron `droppedImport.ts`) names every item that cannot be imported, with why, as a new vault's import does: a folder that cannot be listed, a file this user cannot read, a socket, pipe, or device, a dropped link (links inside a dropped folder are skipped, never followed), a file or folder whose name in the system is not text (`name`: Electron lists names as text, so its path leads nowhere; the line says to lock the vault and use Import, whose walk core runs), and a dropped path that is gone unless the drop handed over its bytes. A drop that tells no path is listed by the browser, which names what it cannot read the same way and goes on. Every one is counted and the first 1,000 named. With any, nothing is copied: the same window as a new vault's (`ImportBlockedModal`) lists them, and Cancel ends the import while Import without them copies the rest; with nothing else left, only Close. A Stop of the import, or closing the file manager, is Cancel. A phone opens no document ahead of its copy, since opening a cloud document may download it, so it asks nothing first; a folder of the picked one that cannot be listed is one line in the window at the end. On both, a folder with no files is made too. On both, the batch follows the import rule (§5.1): before its first file it asks for the room (`import_room`), so a file too large to go in joins the question and files that do not fit refuse the batch (`import_space_short`); a file core cannot read once its copy began (`import_source_unreadable`, with `details.reason`: core's reason from the open or the failed read, also for a phone's streamed document) is left out and the batch goes on, and once the rest is in it is tried once more, one at a time; when the batch ends, the window lists the files that failed again with only Close, above the toast that counts what was imported. What the batch came from no longer answering ends it (`import_source_gone`: core tells for an OS path, and a phone asks its picked folder's grant), as a refusal by the vault does (`import_write_failed`); the vault stays open with what got in. The log keeps only the code, never a path.

**Saving a file (desktop + mobile):** the editor holds every line ending as `\n`, and a save writes the line ending the file has, or the one most of its lines use (`withLineEndingOf`): in a file that mixes them, every line takes that one, also those nobody touched. Every save reads the file first (`saveDraft`). When another app wrote it after the draft began, nothing is written and a window asks: **Use the file** drops the draft, **Save my text** replaces that version, and Cancel keeps both as they are (`useChangedFileQuestion`). The text goes to core in one call, up to 16 MiB (`VAULT_FS_TEXT_MAX_BYTES`), and core replaces the whole file or leaves it as it was, so a save that fails, or a crash in it, never leaves part of each. A longer text is not sent and stays in its tab, with a toast. A file that does not read is not written over. Save all before a lock (`saveDirtyVaultDrafts`) stops at the first file that did not save, names it, and the vault stays open; the question about a changed file is asked in the file manager, not there. A file that is not UTF-8 text, or holds a zero byte, is the tab state `not_text`: a notice, never an editor, so nothing writes over it.

**Find in file (desktop + mobile):** text files and notes have a find field in the path row (desktop: Ctrl+F, ⌘F on macOS; phone: the search icon). It matches the typed text case-insensitively and literally (no patterns). Enter (Return on a phone) or ↓ goes to the next match and Shift+Enter or ↑ to the previous one, wrapping around. With text, the field's search icon becomes a clear button that empties the field, closes it, and drops focus; Escape does the same. The field has a fixed widest size and narrows with the window; the path beside it gives up width first. Code highlights matches behind the text; Read highlights the rendered text, so a match split by formatting (`**fo**o`) is found in Code only. The query is kept per file (`files.<path>.searchQuery`).

**Word wrap (desktop + mobile):** Code wraps long lines by default, and each line number sits on its line's first row. The path-row toggle (desktop also Alt+Z) turns wrapping off for that file (`files.<path>.word_wrap`). Desktop keyboard shortcuts (save, find, word wrap) act only on the file manager on screen; minimized ones ignore them.

**Outline current heading (desktop + mobile):** the outline marks the last heading that reached the top of the note view: the first heading near the top, the last one at the end even when its section is too short to reach the top. Read follows the scroll; desktop Code also follows the scroll and the cursor. On desktop the outline scrolls to keep the marked heading visible.

**Open-tab reorder (desktop + mobile):** drag a tab onto another tab to change strip order (`openTabs`). Desktop: HTML5 DnD. Mobile: long-press (~450ms) then pan. Order is part of `.upriv-workspace.json` persistence. Does not change the active file unless the user also activates a tab.

**Reset workspace.** More options of an open vault's Settings menu opens a dialog with Cancel and Reset. The dialog counts unsaved tabs and blocks reset during file imports, after close or for a newer layout. The per-vault write queue serializes the default snapshot after pending saves. Only a successful write resets the in-memory workspace and advances `layoutGeneration`. Late reads, path checks, media callbacks and debounced saves from an earlier generation cannot restore discarded tabs or drafts. The file manager retains visibility, tree revision and the session’s created and changed lists.

**Workspace layout persistence (`.upriv-workspace.json`):** logical file in the vault's top folder (encrypted with the vault body in `store/`). Hidden from the in-app explorer/editor (reserved name; create/rename/delete/move/open blocked). **Source of truth = vault tree**, not the JSON — on load, drop tabs/folders/selection that no longer exist, as `vault_fs_stat` answers for the paths the layout names. Per-file states keep only what applies to that file, without defaults: nothing for an image or a binary file, a page and zoom only for a PDF, where it was only for an audio or video file, the markdown fields only for a note, and a width only when it is a number (rounded and clamped). A missing or invalid version reads as 1. Unreadable text or a newer `format_version` starts from the layout on screen. A newer file stays untouched for the whole session. Otherwise a file whose bytes differ from the clean layout (stale paths, unknown keys, defaults, or unreadable text) is written again. Host mounts FM with `key={vaultId}` so vault switches remount persistence cleanly. Nothing about the file manager layout is an app setting in `app_settings.toml`.

| Persist (vault `.upriv-workspace.json`) | Do not persist |
|---------|----------------|
| `open_tabs` (+ order), `active_tab_path`, `expanded_paths`, `selected_path`, `explorer_collapsed` (missing or not `true` → shown), `explorer_search_open` (missing or not `true` → closed), `explorer_search_query` (missing → no search), `files` (per file: `markdown_view`, `markdown_outline_open`, `markdown_outline_width`, `word_wrap`, `search_query`, `pdf_page`, `pdf_zoom`, `media_position`; a missing field → Read, outline shown at the default width, wrapped, no search, page 1 at fit, the start), `tree_split_percent` (missing → 20) | Unsaved drafts, dirty dots, session created/modified cues, modal UI, folders collapsed in explorer search results |

**Explorer/editor split (desktop + mobile):** dragging the grip between explorer and editor resizes live; on release the canonical % (4–65) is saved as that vault's `tree_split_percent`. The row layout keeps the explorer at least 64 px wide on screen without storing that floor, so canonical 4 is the minimum on both layouts. Releasing with the explorer under half of that minimum hides it (`explorerCollapsed`) and stores 4. On a phone whose explorer sits above the editor, the explorer takes 65 while the keyboard is up for its search or for a name in a row (`useExplorerTyping`), so what a search finds shows above the keyboard; the saved % comes back with the keyboard gone, or once the editor takes it. On desktop the grip also takes the keyboard: arrows step 1 (Shift: 5), Home and End jump to 4 and 65.

**External links:** Markdown and PDF links are checked locally. HTTP, literal IP addresses, internationalized hostnames with Punycode labels, known shorteners and Markdown labels that look like URLs with a different hostname trigger a warning showing the destination and listing every applicable reason. A mismatched label shows both hostnames. A leading address is compared even with a caption after a space. A bare common file name such as README.md or manual.pdf does not claim a host. Explicit web URLs and www prefixes still count as addresses. Only an explicit false in `[file_manager] confirm_suspicious_links` skips the warning. Confirming with **Don't ask again for this vault** saves that choice in `vault_settings.toml`. Vault settings can restore it. Exports that carry vault settings include the choice. The protocol and credential checks always apply. Electron rejects new windows. Its isolated preload binds each trusted activation to a single use of the original anchor URL, and main validates the sender and URL again.

**Delete confirmation:** deleting a file or folder asks first. The choice is per vault: `[file_manager] confirm_delete` in that vault's `vault_settings.toml`, read on each delete (a read that fails still asks). **Don't ask again** in that prompt saves `false` through `vault_settings_save`; other vaults keep asking. **Ask before deleting files** in Vault settings → Vault turns it back on, with the vault open or closed. Like the vault's name, this yes/no is readable without the password. The prompt, and Unclaimed data's delete question, carry one line (`modal.delete_mode.in_use`) naming the mode the vault's Overwriting setting holds, as the delete of backups does. Every delete is a job (`vault_fs_delete` / `vault_fs_unclaimed_delete` with `job`, `useFileDeleteJobs`): once one runs past `LOADING_APPEAR_DELAY_MS`, the explorer shows **Deleting files…** above its other bars, with Queued… while it waits for the import lane, then its elapsed time, and a Stop (`job_stop`) disabled in its last step; a stopped delete answers `stopped`, and a toast says the rest is overwritten when the vault closes (`modal.file_manager.toast.delete_stopped`).

**Hide explorer (desktop + mobile):** the explorer header starts with one button: a sidebar icon plus the "Explorer" label. It hides the explorer and its resize grip with no leftover strip; the icon alone moves to the start of the tab bar, and pressing it shows the explorer again. The search button follows it, apart from the four actions on the right. As the header narrows, the label truncates with an ellipsis; once only the icon is left, the four actions wrap two by two: new file and new folder stay together, import files and import folder stay together, so the actions show as one row of four or two rows of two. Once wrapped below the label they spread evenly across their row, and the search button, with Refresh when it shows, moves to the right end of the label's row. On desktop, More options of the explorer's right-click menu (empty area / root) also has **Hide explorer**. Per vault (`explorerCollapsed`), because each vault keeps its own layout. Rename and new file/folder type the name in the explorer row, so they show a hidden explorer. Hiding with the button leaves the split % as it was; hiding by dragging stores 4.

**Empty editor (desktop + mobile):** while no tab is open, the editor area shows the explorer's buttons with their names under its notice: New file, New folder, Import files, Import folder, and Find files. They land in the explorer's selected folder like the toolbar's; Find files shows a hidden explorer and opens its search.

**Save (desktop + mobile):** the Save button at the end of the tab strip turns into a spinner the moment it is pressed, while each write seals into the vault, and goes once no tab is unsaved. A file has one save on its way at most: Save, Ctrl+S, or Save in the unsaved prompt joins it, and that save writes what was typed meanwhile before it ends.

**When to write (product):** after layout actions (open/close/reorder tab, expand folder, selection, markdown Read/Code, hide/show explorer, the explorer search bar and its text, show/hide outline and its width, word wrap, the find query, the split, a PDF's page and zoom, where a player is as `useMediaPositions` puts it there) while the FM is open, once they pause for 500 ms (`WORKSPACE_WRITE_DELAY_MS`): typing a search is one write, not one per key. Each write checks the paths it names with core (`vault_fs_stat`), and runs again when the tree revision moves, so a tab whose file was deleted leaves the file. Skip the write if the sanitized snapshot is unchanged. Also flush on FM dismiss, unmount, and vault close/purge (minimize keeps the workspace mounted); a dismiss and a close first put where each player is into it (`handleLayoutFlush`). Dismiss and vault close check the paths the same way for that write. The split % is written when a drag ends (or on a keyboard step on desktop). Does **not** write on every editor keystroke (drafts are not persisted here).

**Where the write lands:** `vault_fs_write` of the root `.upriv-workspace.json` is held in the open session's RAM and reads return it. It reaches `store/` with the next index seal (any committed change, a timed range-write seal) or at close, so a layout change never seals the index on its own. A crash loses the layout written since the last seal, never a file. A range write or truncate of that path drops the held copy first.

**When to restore:** when the user **opens the file manager** for that vault (not auto-open on unlock). The shell paints immediately from memory. Hydration reads `.upriv-workspace.json` after paint and applies it only while memory is still the cold-open layout, so an edit made before that read wins. Tabs, folders, focus, the markdown Read/Code choice, whether the explorer is hidden, whether the outline is open, the split, each PDF's page and zoom, and where each audio or video file was come back as last saved for that vault.

**Current stage:** layout persistence is live on `store/` via `vault_fs_*` (hidden reserved file; missing/corrupt → start clean). FUSE and the in-app explorer omit `.upriv-workspace.json` and the seed file. Portable `.7z` skips `.upriv-workspace.json` and the seed file; a `.zip` of `store/` keeps the ciphertext as-is.

**close:** flush session into `store/`; wipe the `plain_text` unlocked folder if used.

### 9.6 Android — Open in the Files app (Intent)

PRD requirement **RF-A05**. `RevealInFileManager.kt` hands the system Files app a location the user already sees — the data folder, an export folder, an import file, `store/` ciphertext, or a `plain_text` folder: a `content://` URI, or `/upriv-saf-root/…` and `/upriv-saf-tree/<key>/…` turned into a document on their grant (Kotlin keeps each mounted tree's root), opened through `ACTION_VIEW`. The data folder's own grant opens the data folder (the `Upriv` child of a Documents grant). A folder goes to the Files app as its plain document URI with no grant flag: given a tree, or a document addressed through a tree, the Files app shows its own start screen. A file keeps the granted URI, which a viewer reads through. Info gives every path row an open button: a storage-access row shows the tree label and opens the address behind it (`withOpenPath`). An encrypted vault has no plaintext folder to open.

The in-app explorer (copy, move, rename, delete) is the editor on Android. Opening the system file manager does not replace it.

### 9.7 Android — screens (v1)

| # | Screen | Actions |
|---|--------|---------|
| 1 | Welcome | Select vault / Last vault |
| 2 | Unlock | Password |
| 3 | Open | In-app file manager; **Close vault** |
| 4 | Recovery | Unlock encrypted vault. A leftover plaintext folder shows a warning, then **Delete the folder** wipes it |
| 5 | Closing | Progress while `store/` flushes |

**Vault list refresh:** ⋯ → Refresh, or pulling the list down, reloads the vaults and groups. A pull does nothing while a window is open or still closing (`hasOpenModal`) or while a row is being dragged, and its spinner shows only that refresh, not the list's own reloads. A second ask while one runs joins it.

**Long text input:** a `TextInput` that can take thousands of keys in one mount takes its text as a child, never as `value` or `defaultValue`. On Android each revision of the input's native state keeps the one before it alive through a value prop, and dropping that chain overflows the native stack and kills the app (react-native#58020). A key adds a link when JS answers it before the next key lands, so ordinary typing builds the chain and a paste adds one link. The Code input passes its starting text this way (§9.5). The other fields stay on `value`, because one mount does not reach that many keys: names stop at 64 characters, file names at 255, passwords and paths are short, and the find and search fields hold a few words. An empty field also ends the chain. The vault list search needs `value` as well: it rewrites what was typed, and a child does not put the rewritten text back when it matches the last value sent.

### 9.8 Android — app data (outside vault)

The persistable grants are held by Android. The data folder list (`.upriv-data-folders.toml`) lives in the private app folder, which is the phone's app home, and names each row by its `content://` tree; Default is found among the held grants (Documents, or Documents/Upriv). Rust addresses the data folder in use as `/upriv-saf-root`. There is no other store of grants: a row's grant goes when no row of this phone and no export field names its tree any more.

**Do not** store a password there.

### 9.9 Android — recovery and OTG

| Event | Detection | Action |
|-------|-----------|--------|
| Drive unplugged at launch | `choice_failed` (see §9.4) | The Gate shows the list while the search looks for another data folder that answers; the grant stays, so the row works again once its drive is back |
| Drive unplugged while running | `data_folder_unreachable` | Case B: the list stays, the Gate resolves again to `choice_failed`, and the search runs as at launch; the vaults open there end as after a crash |
| Drive pulled or app stopped during a replace | `<name>.<unix-ms>.replacing` beside a missing `<name>` | Next lookup restores the newest aside copy |
| App stopped after a replace's second rename | `<name>.<unix-ms>.replacing` beside `<name>` | The folder's next listing deletes it |
| `app_settings.toml` missing or empty | A file with no key | Read as the defaults; the next resolve writes them, with a toast (§3.2.4). `vaults/`, backups, groups, and logs stay as they are |
| Damaged settings or records | Drop broken TOML lines or sections and keep the rest | Only unrecoverable TOML or invalid JSON is renamed to `<name>.corrupt.<stamp>` and started over with a toast. The data folder stays in use |
| Empty `state.json` | Torn write | Read as no open sessions |
| App killed with a vault open | `state.json` open record, no live lock | Unclean close: the unlock window says so |

### 9.10 Android — manual E2E tests

- [ ] Install APK from HD (OTG) → bind vault → open/close
- [ ] Open unlocked folder on a plain-text vault opens the Files app at that folder (≥2 apps)
- [ ] Edit file in manager → close vault → reopen → change persisted in `store/`
- [ ] Disconnect OTG with vault open → reconnect → locked, and the unlock window says it was not locked normally
- [ ] Data folder on OTG as a row, Default as the other choice → unplug → restart app → the list shows while the search finds Default → reconnect → select the row again → Apply opens it
- [ ] A plain-text vault opens into a row picked on an SD card; with the card removed, the next unlock uses the next row, with a toast; with the card back, the unlock after that uses it again
- [ ] A backup row on an SD card: a close writes there; with the card removed, the next close writes to the data folder with a toast, and the card's section shows it cannot be reached; with the card back, the next close writes there again
- [ ] A vault export still writes into its picked folder
- [ ] Plan B: export `.7z` → ZArchiver opens it with the vault password

### 9.11 iOS (later phase, summary)

- Same vault layout on HD/cloud visible to Files.
- App **only** via App Store / TestFlight — **no** `app/iOS` binary on HD.
- Folder access via **UIDocumentPicker** / security-scoped bookmarks (analogous to SAF).
- A held bookmark whose volume is gone uses the same inspect status `unreachable` and reconnect copy as Android (§9.4). A revoked bookmark is `unauthorized`. Do not add an iOS-only status.
- Unlocked folders on an accessible volume when permission allows; Intent/limitations differ from Android.

---

## 10. App home (outside the data folder)

The app home holds one file, `.upriv-data-folders.toml`: the data folder list, every device's group (§3.5.3). It is also Default on desktop, where Setup makes `.upriv/` when Default is chosen. The device ID fallback file (`device-id`, §3.5.1) lives in the per-user app folder, never beside a portable copy.

| Launch | App home |
|--------|----------|
| `npm run electron:dev` | `dev/` (`UPRIV_DEFAULT_DATA_FOLDER_ANCHOR`) |
| AppImage / portable exe | Beside the downloaded file |
| Installed, Linux | `$XDG_DATA_HOME/upriv` or `~/.local/share/upriv`; Electron makes the folder it sits in (`0700`) on an account that has none |
| Installed, Windows | `%LOCALAPPDATA%\Upriv` |
| Installed, macOS | `~/Library/Application Support/Upriv` |

Content: TOML, one `[devices.<id>]` group per device that has one (§3.5.3). The file exists only while some group does. Drop broken lines or sections (§3.2.4). Only an unrecoverable file is renamed aside, starting a new list with this device on Default and a toast at the Gate. **Do not** store a password here.

---

## 11. Limits and validation

| Rule | Suggested value |
|------|-----------------|
| Plain-text folder size before close | warn if > 3 GB |
| Free disk space | `free >= size(session) + size(store/) + 512MB` |
| Unlocked folder name | block `..`, dangerous symlinks on extract |
| Folder list row name | up to 80 characters |
| Folder status check | `FOLDER_STATUS_CHECK_LIMIT` (5 s); a check that decides a switch `FOLDER_SWITCH_CHECK_LIMIT` (30 s) |

---

## 12. Security — implementation checklist

- [ ] Close verifies the session and `vault.header` before backup or flush; the index is written atomically (temp + rename, primary and `.copy`)
- [ ] `zeroize` password and session keys
- [ ] The `.log` files under `.upriv/logs/` hold no password, encryption key, host folder path, or anything stored in a vault (no file content, path, or name): a failed request logs only its code (`rpc_error`), an import logs codes and counts and never a path it reads, every `reason` is a code, `data_folder_ready` / `data_folder_applied` / `data_folder_entered` / `data_folder_leaving` log only source/device metadata, and the UI's own lines carry no id, name, or path. They name vaults by id (and by display name in `vault_renamed`). Vault names and folder paths are in the clear in `app_settings.toml`, `vault_settings.toml`, `persistence.json`, `state.json`, and `.upriv-data-folders.toml`.
- [ ] Do not follow symlinks when wiping a plaintext folder
- [ ] Overwrite the plaintext folder before removing it
- [ ] `fsync` after each file overwrite (HDD)
- [ ] Recovery **Delete the folder** uses the same wipe

---

## 13. Tests

### 13.1 Unit (Rust)

- Parse settings + defaults
- Relative path resolution
- State machine transitions (mock seven_zip)

### 13.2 Integration

- Create vault temp dir → open → touch file → close → reopen
- Close without a password → `store/` holds the open session
- Orphan plain-text folder → recovery close
- Kill during close → orphan `.new`, original vault intact
- After close with wipe on HDD → forensic recovery **does not** restore plain-text folder files (manual test with recovery tool)
- Two unlocked folder rows: unplug the first → an encrypted vault's attach mounts in the second with a toast; plug it back while the vault is open → nothing changes; lock and unlock → it mounts in the first again
- A backup row on a USB drive that comes back under another letter (Windows) or mount point (Linux): the next backup goes to that drive, and the row says where the folder was found
- A plain-text vault left by a crash on an unplugged drive stays blocked, opens after the drive returns, and Forget unblocks it
- Unplug the drive of an open vault with a file just saved, plug it back → a toast says the vault is locked, the unlock window says it was not locked normally, and it unlocks as last saved; put a copy of the data folder on another drive in its place → nothing is written to that copy
- Unplug the drive of an open plain-text vault's folder → no file of the vault changes, a toast says the folder was away, and changes made there afterwards are not saved until the next unlock
- Delete most of an open plain-text vault's folder → the window lists the files; Put them back writes them again, and a lock with no answer keeps them in the vault
- Two data folders: launch with the first unplugged → the second opens and the notice names both; plug the first back → the notice offers it within a minute, and nothing changes until its button; start Upriv again → the first opens. Unplug the data folder in use while Upriv runs with a vault open → the search opens the other with a toast naming the vault that closed, and that vault recovers once the drive is back

### 13.3 Manual E2E

- exFAT HD Windows ↔ Linux
- 7-Zip opens an exported portable `.7z`

---

## 14. Build status (for AI/dev)

**v1 scope:** Linux + Windows desktop, and Android (PRD §3.5).

**Built:**

- **`upriv-core`**: settings, paths, `store/` crypto, in-process `.7z` (no plaintext temp).
- **Virtual mount**: **FUSE** (Linux) and **WinFsp** (Windows) — the unlocked folder writes through to `store/` (`encrypted` only), attached after the open.
- **`vault::plain`**: real unlocked folder while open; close reads that folder and overwrites it before removal (no virtual mount). Close now does neither.
- **Folder lists**: per-device lists for the data folder, the unlocked folders, and the backup folders, whose order decides which folder is used, with other devices and phone trees (§3.5).
- **open/close** for both `encrypted` and `plain_text` (Linux + Windows); unlock checks the password with Argon2id before any write.
- **Recovery**: an unclean close, said by the unlock window; a leftover `plain_text` folder; an import of a new vault that an error, a quit, or a crash cut off (keep what got in, or delete); the rebuild of a lost header (from the blobs' key copies) or index (from their records and the backups).
- **Password change** (a new key, every file rewritten, Finish after a crash) and **Unlock effort change** (the keys stay, every key copy updated), as jobs; **Delete vault** and **delete backups** as jobs in three modes, in one delete queue, with Delete now.
- **Electron** UI: vault list (§8.2), Lock/Unlock, settings/backups modals, in-app file manager (group selection, Save in the menus, hidden blocks in Read, PDF tabs read by range through pdf.js, image tabs with zoom and full screen, audio and video tabs played by range from RAM).
- **Packaging**: AppImage + `.deb` (Linux, glibc 2.28 and newer: `scripts/build-linux-daemon.sh` links the daemon and the FUSE helper against it with zig), NSIS + portable `.exe` with the WinFsp installer (Windows). Every package has Electron's `RunAsNode`, `NODE_OPTIONS`, and inspect-argument fuses off. The Windows uninstaller, which an update runs too, deletes only the program's own files (`build/installer.nsh`), never the whole install folder. The `.deb` keeps Chromium's sandbox; the AppImage runs without it where AppArmor blocks unprivileged user namespaces (Ubuntu 23.10 and later). No `7zz` binary.
- **React Native Android** (`dev/apps/mobile/`): UniFFI bridge → `upriv-core`; storage-access data folder; open/close; in-app file manager (its selection mode, PDF tabs in the native `UprivPdfView`, image tabs with zoom and full screen, and audio and video tabs in the native `UprivMediaView`); no picture in the recent apps screen from Android 13; single APK.
- **Auto-close**: idle time inside Upriv per vault, with a warning toast.

**Remaining:** macOS mount, React Native iOS (document picker + same core).

---

## 15. Recorded decisions (ADR summary)

| Decision | Choice | Reason |
|----------|--------|--------|
| Rest format | `store/` (Argon2id + HKDF + XChaCha20-Poly1305, AES-SIV names); `.zip` of `store/` or `.7z` only as export | Offline guessing pays Argon2id; per-file chunks; `.7z` stays the portable plan B |
| Core language | Rust | Security, FFI, desktop daemon |
| Desktop UI | React web + Electron | Stable executables Linux/Win/Mac (x86 + ARM); AppImage validated (2026-07-03) |
| Mobile UI | React Native | Single APK/IPA; TS structure shared with desktop |
| UI security boundary | Presentation only in JS/TS | Crypto, RAM, disk, 7z in `upriv-core` only |
| v1 platforms | Linux + Windows desktop, and Android | Desktop parity from day one; shared `mount/` trait (FUSE / WinFsp); portable vault format |
| Settings | TOML + defaults | Readable, cross-platform |
| Password on HD | Never | Session keys stay in RAM |
| Data folder | A per-device list in the app home (`.upriv-data-folders.toml`): rows, then Default beside the app; `UPRIV_DATA_FOLDER` overrides | Portable first; a data folder carried between machines finds each machine's own folders again |
| Folder lists | One group per device under each feature's table, no device store; the order is the whole rule: the first folder that works is used, asked again at each use, and what Upriv finds is never saved over it | Settings fix themselves and say so; nothing deletes or forgets data the person may still need |
| Device ID | HMAC-SHA256 keyed by the OS machine ID over `upriv-device-v1` | Survives an app reinstall and a roaming home; the stored ID cannot be matched to the machine ID |
| Encrypted vault's unlocked folder | Attached by its own call after the open | The open never waits for a folder, and the open/close queue is never held behind one |
| Open vault whose drive goes away | The session holds its `store/` open, checks folder and index before each write, and ends as after a crash once either is another one | A path says where a store was, not which one is there: writing on could mix two copies of a vault |
| Copies in a plain-text folder | A copy proves the person's work only once the drive holds it; a loss of most of the folder waits for the person | A drive that lost what it was given looks like a person deleting or emptying files |
| Android data folder | Storage-access grant on Documents/Upriv | Survives uninstall; no broad storage permission |
| Android distribution | An APK, installed once | Mandatory install; not loose “folder app” |
| Portable mode | Portable `.exe` (Windows) and AppImage (Linux): no install, data folder beside the file; a read-only folder falls back to user data; macOS is installed only | One file for users who do not want to install (PRD §3.5.1) |
| Data folder | `.upriv/` groups system | UX: at the root only the portable app files, `upriv-unlocked/` while a vault is open beside the data folder, and `.upriv/` |
| Mobile file editing | In-app file manager | No FUSE on Android; plaintext stays in RAM |
| Vault metadata storage | `vault_settings.toml` `[vault]` | User metadata (`display_name`, `order`, `hidden`); readable without unlock; UI advises a discreet name; not sync manifest |
| Change password | Closed vault only; current password required; a new key and every file rewritten with it, file by file; an optional start backup that never blocks; a stop keeps the old password with a fresh write key; a crash settles with the new password | Nothing in the vault opens with the old password afterwards, never a second copy of the vault on disk, nobody locked out; snapshots keep the password from when they were written |
| Unlock effort | Argon2id on exactly 4 lanes; memory 32 MiB to 8 GiB and 1 to 64 passes, chosen at create (256 MiB and 8 passes by default) as radios plus a number input; the free RAM checked before a derive | The lanes speed the unlock on several cores and change nothing for a guesser; the memory and passes are what a guess costs, so they are the person's choice, never the device's |
| Unlock effort change | Closed vault only; the keys stay; header and name index resealed; every key copy updated by its pass; no backup | A new key protects nothing while the password is the same; a copy at the earlier cost would keep the cheaper guess |
| Key copy in every blob | The 4096-byte header block each blob was written under, at offset 0 | Any blob plus the password opens its file; a lost header comes back from the blobs |
| Cut-off import | `[importing]` in the new vault's `vault_settings.toml` from its create until every file is in; an error after files got in, a quit, or a crash leaves it, and the vault is in recovery: Keep what was imported (the unlock) or Delete vault | What a long import got in is the person's to keep; a running import, a finished one, and a vault made from carried settings are never flagged |
| Overwriting setting | One vault setting (`keys`, `none`, `all`) for everything an open vault lets go of, the delete of backups, and rotation; released blobs sealed with their layout and taken out after a seal that flushed; `all`'s full overwrite at the close, with no key in RAM | Nothing deleted can be opened, even with the password or a copy of the key, once its delete is done; a crash finishes the same way |
| Positions list | `store/positions.json`: run starts only, valid only beside its index | A delete without the password strips what opens each blob instead of every byte, and the list shows no size |
| Hide file sizes | Padmé lengths with filler before the newest record; edits fill the filler, the close swaps the record in place | No exact size shows, and editing a padded file never rewrites it |
| Delete vault | A job in its own window from the Settings menu, in a mode (`keys`, `none`, `all`) that starts on the Overwriting setting; `[deleting]` in `vault_settings.toml`, removed last; Continue in the recorded mode; Delete now while its mode overwrites | A crash never hides a half-deleted vault, and in `keys` mode nothing left on the disk opens, even with the password |
| Delete backups | A job from the Backups window, closed vault or recovery, in the vault's Overwriting mode; each zip recorded and set aside as `<name>.deleting` before it is erased; Continue and Delete now in that window; rotation uses the same steps | A crash never leaves a zip that reads as a backup, nor one Continue cannot finish |
| Settings UI (v1) | Subset of TOML; explicit save/discard | Hide `id` and paths |

---

## 16. Technical references

- [`sevenz-rust2`](https://crates.io/crates/sevenz-rust2) (in-process `.7z` export/import)
- [Electron](https://www.electronjs.org/)
- [React Native](https://reactnative.dev/)
- `ARCHITECTURE.md` in this repository (cross-platform stack, ADRs)
- `prd.md` in this repository

---

*This SDD should be read together with `prd.md`. Any AI or developer can start with the `upriv-core` crate and open/close integration tests.*
