# PRD — Upriv

**Language:** English (UI copy: `dev/apps/shared/locales/` — see `LOCALE.md`)

> **Rest layout, storage modes, backups, and export:** [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md). Two modes (`encrypted`, `plain_text`); rest = `store/`; lock = close; export is an action (`.zip` of `store/` or `.7z`).

**Product Requirements Document**  
**Product version:** `0.1.0`, the first release  
**Date:** 2026-05-31  
**Status:** Draft for implementation kickoff  
**Companion:** `sdd.md`, `ARCHITECTURE.md`

---

## 1. Product vision

### 1.1 What it is

Upriv is a **portable vault manager**. At rest the vault body is **`store/`** (Argon2id → HKDF → XChaCha20-Poly1305 chunks, AES-SIV names). **Lock = close** (flush the session into `store/`). Portable files are a **separate export action**: recommended ordinary **`.zip` of `store/`** (zip is an envelope, no zip password), **`.7z`** (logical Plan B; it may go with no password, which is marked Insecure), or a **plain-text `.zip`** (not encrypted, so a person with the password can always take their data out). Canonical protocol: [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md).

**v1 (the first release, `0.1.0`):** both storage modes on **Linux and Windows desktop** (Electron + `upriv-daemon` + `upriv-core`): default **`encrypted`** (FUSE on Linux, WinFsp on Windows; decrypt in RAM) and exception **`plain_text`** (real plaintext unlocked folder on disk while open, UI warning + wipe on close), and on **Android** (in-app file manager, no FUSE). macOS and iOS follow the same layout later. In these documents `v1` names that release, not version `1.0.0`.

The user opens with a password, edits via a virtual mount / in-app file manager (or the plaintext unlocked folder in `plain_text`), ciphertext stays in `.upriv/vaults/<vault_id>/store/`, and close writes the session back into `store/`. Export (when the user asks) writes `{display_name}-upriv.zip`, `{display_name}-sevenzip.7z`, or `{display_name}-plain-text.zip` **outside** the vault directory — never a durable twin beside `store/`.

Differentiators vs. manual 7-Zip use:

- Guided flow: **Open vault → Work → Close vault**
- **Standardized** vault-oriented layout (`.upriv/app_settings.toml`, `vaults/<vault_id>/` per vault)
- Works on **external HD, local system folder, or synced cloud** (as long as the vault is a folder)
- **Plan B:** export a `.7z` that opens in 7-Zip / ZArchiver (weaker offline guessing than `store/`; honest copy — not “more secure than 7-Zip”)
- After an unclean close an encrypted vault is locked, and the unlock window says that it was not locked normally. A leftover `plain_text` folder stays until the user removes it

### 1.2 Problem it solves

| Problem | Upriv solution |
|----------|-----------------|
| LUKS / BitLocker don't open on all devices | Portable `store/` + optional `.7z` export |
| Cryptomator: proprietary format; paid mobile | Open protocol in `store/`; Android from the first release |
| Manual 7-Zip: easy to forget to recompress; plaintext folder on HD | Encrypted `store/` + virtual unlocked folder; `.7z` only on export |
| Passwords/sensitive files on exFAT without encryption | One vault folder with Argon2id + AEAD at rest |
| Multiple PCs / HD / local folder | Same vault layout anywhere |

### 1.3 Target audience

- Technical or semi-technical users who store **passwords, documents, keys, exports** (not focused on huge videos/VMs).
- Wants **one place** (HD or folder) with strong encryption and access on **Windows, Linux, and Android** (macOS and iOS later).
- Values **export to ordinary zip / 7-Zip** and ease of use.

### 1.4 Non-goals (v1)

- **macOS and iOS** — the layout stays portable, so they can follow.
- Replace cloud password manager (Bitwarden, etc.) — can **store** exports inside the vault.
- Full-partition encryption (LUKS/VeraCrypt).
- A custom “Upriv file” type — the recommended portable file is an ordinary `.zip` of ciphertext.
- A durable `.7z` copy of `store/` at rest.
- Replace full-disk encryption at OS/firmware level.

### 1.6 Storage modes (shipping)

**Two modes.**

| Mode | ID | When to use | Close behavior | v1 UI |
|------|-----|-------------|----------------|-------|
| **Encrypted directory (default)** | `encrypted` | Normal use. Rest = `store/`. While open: decrypt in RAM (FUSE/WinFsp; in-app file manager on mobile). | Lock = close → flush session into `store/` → `closed` | **Yes** |
| **Plaintext folder while open** | `plain_text` | Large vaults / when RAM cannot hold the working set. Rest = `store/`. While open: real plaintext files in its unlocked folder. UI badge **Not recommended**: while open, anyone or any app that can read the folder reads the files, and system copies can outlast the wipe. | Lock = close → write `store/` → wipe that folder → `closed` | **Yes** |

**`encrypted` RAM:** decrypted content is served through the virtual mount / session buffers. Open, edit, or close may **fail** if RAM is insufficient — never silently spill plaintext to ordinary disk. UI: `warning.encrypted_ram`. Prefer **`plain_text`**, smaller vaults, or more RAM when hardware cannot meet this limit.

The user chooses the mode when creating the vault, and changes it on the vault's **Storage** screen with the vault's password, while the vault is closed (RF-43e). The choice is sealed in the vault's index, where only the password changes it; `vaults/<id>/vault_settings.toml` `[storage]` holds a copy for what shows before the password. UI warnings: `warning.encrypted_ram`, `warning.plain_text`.

`plain_files` says what a plaintext folder holds: `chosen` (default, **Only files I choose**) or `whole`. It is a choice inside `plain_text`, not a third mode, and it is sealed with the mode.

**Helper (shared domain):** `storageModeIsPlaintext` = `plain_text`. Both modes keep `store/` at rest and both can export.

### 1.7 Vault states

**Rule:** on disk, persistence is always **`closed`** (`store/` present). **`open` is runtime only.**

| State (ID) | UI (i18n) | What exists |
|-------------|---------|----------------|
| **`open`** | `vault.status.unlocked` | Session + mount (or the plaintext unlocked folder for `plain_text`) + `store/` |
| **`closed`** | `vault.status.locked` | `store/` at rest; no session |

```text
encrypted / plain_text:
  closed ──open──► open ──close──► closed
  # plain_text open: plaintext unlocked folder (wipe on close)
```

- Implementation transients: `closing`, `opening`, `recovery` (not resting UI states).
- **`open`:** active lock + mount (or plaintext unlocked folder) + session key in RAM. Folders on disk are **not** sufficient.
- **`closed`:** `store/` at rest + no active session.
- **Unclean close:** Upriv ended with the vault open (a crash, a power cut). An encrypted vault is locked all the same: the list reads Locked, and the unlock window says in one line that it was not locked normally.
- **Recovery:** the vault has something to settle before it unlocks. A leftover `plain_text` folder is not adopted as the open session: recovery wipes that folder. An import into a new vault that an error, a quit, or a crash cut off keeps what it got in: the vault is in recovery, named Import not finished, until the person keeps it (the unlock) or deletes it; one that ends before any file got in deletes the vault, which holds nothing. One the person stops keeps what it got in too, with no recovery: the vault closes, opens like any other, and a toast says the import stopped before it finished; files the copy had already failed to read are named, and the files the stop kept out are counted, in the toast and in the end window; a stop before any file got in removes the vault and still names those files; the person deletes a vault the stop kept whenever they like; a vault whose making a crash cut off holds nothing to keep and is removed at the next launch. Dead header → create a **new** vault from backup (do not dual-pick archive vs store). Both index files dead under a header the password opens → the unlock offers **Rebuild from its own data**, from the recovery records each file's blob carries and the vault's backups, then opens the vault; a backup can still make a new vault.

**Detection on startup (per vault):**

| Situation | Result |
|----------|-----------|
| Active lock + mount | `open` |
| Unclean close of an encrypted vault | `closed`, said in the unlock window |
| Leftover plaintext folder | **`recovery`** |
| `store/` + manifest `closed` | `closed` |
| Dead header | rebuild from the vault's own data; create from a backup when no key copy opens |
| Both index files dead, header opens | unlock offers Rebuild from its own data; or create from backup |

### 1.9 v1 flows (both modes)

#### `encrypted` (default)

| Step | What |
|-------|--------|
| 1 | **Open:** unlock `store/` (`vault.header`); decrypt in RAM. |
| 2 | **Session:** the in-app file manager at once; on desktop, the vault's unlocked folder is then mounted when its switch is on. No durable plaintext tree on ordinary disk. |
| 3 | **Edit:** each save updates the session **and** persists ciphertext chunks in `store/`. |
| 4 | **Close:** flush session into `store/`; optional backup = Stored zip of `store/` as `rotating/<stamp>-<id>.zip` in the vault's backup folder in use (no zip password). |
| 5 | **Close:** unmount, zero password/keys in RAM → **`closed`**. |

#### `plain_text` (plaintext while open)

| Step | What |
|-------|--------|
| 1 | **Open:** the vault's unlocked folder on this device, the first of its list that works, named in the unlock window before the password (asked before the password while the list holds none). With `plain_files = "chosen"` it starts empty, so opening takes about as long as RAM mode. With `"whole"`, stream `store/` into it. No FUSE/WinFsp. |
| 2 | **Edit:** what is in the folder is the working copy of those files. `store/` stays the source of truth, and the in-app file manager reads, edits, deletes, and finds every file, sent or not. Outside edits are saved after the folder is quiet, which Linux and Windows report at once, on a two-minute pass, and on close. Deleting a sent file from the folder deletes it from the vault for good, with no extra step, unless most of the folder is gone or empty at once: then the vault keeps every file and a window asks whether to put them back or do the same in the vault. A folder whose drive went away or was replaced is not used again until the next unlock, and Upriv says so. **Remove from folder** wipes the folder's copy and keeps the file. |
| 3 | **Lock:** the same triggers as RAM mode. Lock starts the close immediately. A clean wipe removes the folder. |

**Accepted trade-off (v1):** after reboot, the user **must re-enter the password** to open again. Data in `store/` is not lost. Crash while `plain_text` is **open** leaves plaintext on disk until close/wipe.

**Export (separate action):** user chooses `.zip` of `store/` (Recommended), portable `.7z`, or a plain-text `.zip` (Insecure). **This vault must be closed** (other vaults may stay open). An import of a file and create-from-backup copy a frozen tree; they do not require the source vault closed. `.7z` never stores `.enc` blobs; zip envelope has **no** zip password.

### 1.8 Technical mitigations (architecture)

| # | Risk | Product mitigation |
|---|--------|----------------------|
| 1 | Incomplete close | The vault is locked and unlocks as last saved; the unlock window says it was not locked normally. A leftover plaintext folder is wiped in recovery. Create-from-backup is for a dead store (row 2) |
| 2 | Dead `vault.header` / index | Rebuild from the vault's own data; a new vault from a backup zip when no key copy opens — not a dual store/`.7z` picker |
| 3 | Direct writes to the unlocked folder on HD (`encrypted`) | **Virtual** mount (FUSE/WinFsp) or in-app FM; tests that forbid persistent plaintext |
| 4 | Plaintext temp when exporting `.7z` | Pack in process with `sevenz-rust2`; never stage a decrypted tree |
| 5 | Swap/hibernation | **Minimize** swap of sensitive buffers (`mlock`, RAM buffers); do not promise 100% on all OSes |
| 6 | External apps (Word, etc.) | An encrypted vault's unlocked folder switch decides. Off keeps the files in Upriv. On is a folder on this computer, and apps that can see that path can read the files |
| 7 | Encrypted traces on SSD | Ciphertext in `store/` / `upriv-backups/`; `plain_text` wipe is best-effort on flash |
| 8 | Two PCs on same HD | `runtime/<id>.lock` + warning; simultaneous use remains user responsibility |
| 9 | `plain_text` mode | Strong UI warning; wipe on close (documented SSD limits) |
| 10 | Custom crypto | Standard primitives (Argon2id + AEAD); universality/portability via **`.7z`** |
| 11 | Old backups | UI: list/export/delete; **create new vault from backup** (no in-place restore) |

**Store encryption:** use the most mature and auditable libraries and formats possible (do not reinvent AEAD/KDF). A backup is a Stored `.zip` of `store/`; Plan B is the **`.7z`** export.

---

## 2. Main use cases

### UC-0 — Create new vault (from scratch, not import)

1. User clicks **`app.new_vault`** on the vault list screen.
2. Enters **`display_name`** (validated per RF-15b); the UI advises choosing a discreet name that does not reveal what the vault holds, since the name is not encrypted.
3. Enters **password** and **confirm password** (required; must match). One line under the password says when it is objectively poor (RF-60); any password is accepted.
4. App creates `vaults/<vault_id>/` layout, writes `vault_settings.toml`, and initializes `store/`.
5. Vault opens (or appears in the list as `closed`).

**Import path (RF-15i) is different:** an Upriv vault, in a `.zip` or in a folder, keeps the password it has, and nothing is asked. A `.7z` with a password asks for it and tests it; the new vault then takes that password (the default) or a new one the user types and confirms on the same step. A `.7z` with none asks only for the new vault's.

### UC-1 — Portable on an external HD (no install)

1. User copies the portable app to the HD root: `Upriv-<version>-portable-x64.exe` (Windows) and/or `Upriv-<version>-linux-<arch>.AppImage` (Linux) (§3.5.1).
2. Runs it from the HD. The first run creates `Upriv/.upriv/` beside the file; later runs, on this or another computer, open the same one.
3. Enters password → the vault opens in the in-app file manager, and in its unlocked folder when that is on → edits files. On Windows an exFAT or FAT drive cannot hold an encrypted vault's unlocked folder, so Upriv uses the next folder of the list that can; with none, the in-app file manager still works.
4. **Close vault** → the session is flushed into `store/` and the unlocked folder goes away; only ciphertext persists. `.zip` / `.7z` export is a separate action.
5. On another computer, the same data folder finds that computer's own unlocked folders and backup folders, kept per device; a computer Upriv has not seen uses the defaults.

### UC-2 — Installed app, or a data folder elsewhere

1. App installed (`.deb`, Windows setup) — the data folder is the user-data folder — or portable anywhere.
2. **gear menu → Data folder** → add a folder to this device's list and Apply: one that already holds a `.upriv/` (or a folder named Upriv holding one) opens as-is; any other gets a folder named Upriv with a new `.upriv/` in it. The list keeps every folder added, in the person's order: at each start Upriv opens the first one that answers and says so when it is not the one used last time. When the one in use is pulled while Upriv runs, the next one that answers opens. A folder above the one in use that comes back is offered with a button and opens by itself only at the next start. While a data folder opens, at the start and at every switch, the Upriv icon covers the screen until its vaults are there. One that cannot be read is refused before Upriv leaves the one in use, and one that fails later brings the one before it back, with a message.
3. Same open/close flow.

### UC-3 — After a crash

1. Data folder reachable; `.upriv/state.json` still records an open session (or a plaintext folder), but no running app holds the vault's lock.
2. The vault list shows an encrypted vault as locked, and a plaintext vault whose folder was left in **recovery**.
3. Encrypted vault: the unlock window says that it was not locked normally; the user unlocks with the password and gets `store/` as last saved. Plaintext vault: **Delete the folder** wipes the leftover folder; then unlock.
4. A plaintext folder left on a drive that is not connected keeps the vault from opening on that device: the row names the device and the folder, with Retry once the drive is back, or Forget, which leaves the files there as they are.
5. A drive that goes away while a vault on it is open, comes back without something Upriv had written, or gives its place to another one: Upriv locks that vault at once, writes nothing more there, and a toast names it. Once its drive is back it unlocks as last saved, and the unlock window says that it was not locked normally.

### UC-4 — Plan B without Upriv

1. User **exports** `{display_name}-upriv.zip` (Recommended — ciphertext envelope) or `{display_name}-sevenzip.7z` (logical Plan B). Neither file lives in the vault at rest.
2. Opens the `.7z` with 7-Zip / ZArchiver + password (documented in `README.md` in the vault's top folder if needed). The zip lists opaque ciphertext; only Upriv decrypts it.

### UC-5 — Vault on Android (OTG HD)

1. **First time on phone:** user installs Upriv from its APK (a copy kept on the HD, or another source); opens app from Android launcher.
2. **Link the data folder:** setup opens the system screen on Documents; the user confirms once and Upriv opens the data folder already in `Documents/Upriv`, or makes one there (before that confirmation it cannot tell which, and its texts say both) — or the user adds another folder to the list (an OTG HD included). Each grant persists.
3. **Open vault:** enter password → the vault opens in the **in-app file manager**; in `encrypted` decrypted files stay in RAM. `plain_text` writes its plaintext folder into the unlocked folder its list selects on this phone (a picked folder, an SD card included).
4. **Work:** edit in the in-app file manager. **Open unlocked folder** hands a plain-text vault's folder to the system Files app.
5. **Close vault:** in Upriv → flush the session into `store/`; `plain_text` also wipes and removes its plaintext folder.
6. **Next times:** open installed app; use already authorized vault URI (no need to reinstall APK if app stays installed).

**Android v1 non-goal:** run app "unpacked" from HD folder (without installation).

---

## 3. Functional requirements

### 3.1 Vault lifecycle

| ID | Requirement | Priority |
|----|-----------|------------|
| RF-01 | Create new vault (`vaults/<vault_id>/` layout + `.upriv/app_settings.toml` + `store/`) | P0 |
| RF-01b | **Create-new wizard (not import):** require password + confirm password; advise choosing a discreet vault name that does not reveal what the vault holds | P0 |
| RF-02 | Open vault (`encrypted` default): validate password, load encrypted store into the in-app file manager at once; on desktop, then mount its unlocked folder when its switch is on, without holding the open | P0 |
| RF-03 | Expose the unlocked folder to the user (vault row **Open unlocked folder**, file manager **Show in unlocked folder** → OS file manager) | P0 |
| RF-04 | Close vault (`encrypted`): unmount the unlocked folder, flush session into `store/` using **session keys** (not a newly typed password), clear session keys. Default lock has **no password prompt** | P0 |
| RF-04h | `plain_text` mode: rest = `store/`; while open plaintext files in its unlocked folder; UI **`warning.plain_text`** + badge **not recommended**; lock always **close** + wipe that folder → `closed`. Lock starts immediately and does not ask for the password | P1 |
| RF-04c | (`encrypted`) Require sufficient RAM for the **entire unlocked vault** while open; fail open/edit/close with user-visible error if not; UI **`warning.encrypted_ram`** (RF-UI-17) | P0 |
| RF-05 | On close: verify **open session / `vault.header`** before backup or flush — failure aborts; `store/` unchanged. Flush uses the open session keys. Lock does not ask for the password and does not write the header | P0 |
| RF-06 | Atomic write of `store/` (header + index + chunks); `.7z` is never kept at rest | P0 |
| RF-07 | Backup on close: Stored zip of `store/` as `rotating/<stamp>-<id>.zip` in the vault's backup folder in use (RF-07c) if `[backup] enabled` (no zip password). `skip_unchanged` (default on) skips the zip when vault files match the last backup, a close's or Back up now's; with `keep_current` (default on) only while a backup in the folder in use, a pinned one too, holds the vault as it is, so that folder always holds one; the file manager workspace is not a change | P1 |
| RF-07b | Retention (`[backup] retention`): `keep_last` (only the latest backups, 2 in a new vault) or `keep_all` (history: each close's zip is pinned, so a later `keep_last` never deletes it). The backups retention deletes sit in a folder of their own, `rotating/`, beside `saves/`, with a `README.md` that says Upriv deletes the oldest there and how to keep one; moving a zip to `saves/` by hand keeps it too. Settings that do not say which, or how many, keep every backup until the person chooses again. A backup is never deleted while it holds a file whole that the newer ones hold damaged | P1 |
| RF-07c | **Backup folders:** a list per device, as the app's (App settings) and for one vault: rows the person added and Default folder (`upriv-backups/<id>/` beside `.upriv/`), a vault's list also As App settings, in the order the person gives them. Desktop and phones alike. Every row, the app's or a vault's, holds the zips in `upriv-backups/<id>/`. A rename of the vault renames its folder in every place, and one whose drive is away takes the new name before the vault's next backup. Backups there that Upriv has on record go along; the vault's others stay, and Upriv says how many, unless the person takes them too | P1 |
| RF-07d | **The order decides:** each backup goes to the first folder of the list that works, so one that was away is used again by itself once it is back. **Use this time** on any folder of the list, a new one too, followed by Save gives it priority until Upriv closes, whatever else changes in the list; a folder that cannot be chosen says why. Use always, a button on its card, puts a folder first in the saved order. Upriv never changes the order, and says where a backup went only when that is another folder than last time. A drive that comes back under another letter or mount point is found by the ID of the folder Upriv made in it. Where Upriv's folder is gone from a row, Upriv makes none in its place until the person takes the row off the list and adds the folder again. A row whose folder does not answer says so, with what to do and Check again. With no folder that works, no backup is made and Upriv says so. Close now and Stop write no zip | P1 |
| RF-07e | Changing folders leaves existing backups in place until the person moves them. Zips in a folder no longer in use stay listed, dimmed, and are never rotated or deleted automatically; automatic deletion touches only the zips Upriv recorded writing, in the folder in use. A folder that cannot be reached can be forgotten; its files stay. An older backup that holds data the vault lost on the disk outside Upriv (a flipped bit, a blob gone) is pinned instead of rotated, the close's toast says so, and the next open checks the files that changed and marks one that no longer opens | P1 |
| RF-07f | **Name a backup:** the name is its file name (`<name>.zip` in `saves/`, `<name>_2.zip` while that name is taken there; up to 80 characters and the room its folder's path leaves) and pins it; only the file name changes, and an empty name gives back the name it was written with. The name field stops taking characters at that limit | P2 |
| RF-07g | **Back up now** runs one manual backup at a time in request order, once per vault in the queue. The row and Backups show Cancel while waiting and Stop while running. Closing Backups keeps the queue. Quitting or changing data folders drops waiting requests. | P1 |
| RF-08 | Recovery UI if a plaintext folder record exists with the vault logically "closed"; a session record alone is said in the unlock window | P0 |
| RF-09 | Open an existing data folder: Default beside the app (or the user-data folder when installed), or a row of this device's data folder list, chosen in the Gate or the Data folder window | P0 |
| RF-09a | **Delete data folder** in Setup and Data folder opens an inline panel inside the chosen folder's card to mark the folder for deletion (with Undo), and runs sequentially when the window's primary Apply or Continue button is confirmed, erasing the chosen `.upriv` and removing its saved row on this device. Saved rows removed from a folder list also stay visible as marked for removal with Undo until Apply or Save. The containing folder and Default stay. Confirm by typing the folder name, an underscore and the vault count including hidden vaults. A change to the selected location, vault list or pending deletion requires a fresh confirmation. The panel warns about newer files and plain-text copies that can remain, and offers to include outside backups. A live vault blocks deletion. Deleting the active folder requires an idle app, shows full-screen progress and returns to Setup or the next folder of the list. Android requires an idle app at the start of every deletion. Queued deletes run one at a time and can be cancelled while waiting; other folders show progress inside their card with **Delete now** skipping remaining overwrites. **Continue** resumes a marked folder with its recorded choices. |
| RF-10 | Keep the data folder list, one group per device, in the app home (`.upriv-data-folders.toml`), and the last opened vault in `app_settings.toml` `[ui]`. Upriv opens the first data folder of the list that answers, at each start and once the one in use is lost, and says which one it opened and which one it used last, since each holds other vaults. While it runs it never changes to another by itself: one that comes back is offered with a button, which opens it for that run and leaves the list as it is. Vaults left open in a lost one close as after a crash, are named, and recover once it is back. An opening whose drive does not answer goes on, and after 30 s offers the list, so the person can choose another data folder | P1 |
| RF-11 | **Multiple vaults** per HD: one `vaults/<id>/` folder per vault (`vault_settings.toml` + encrypted `store/`) | P1 |
| RF-12 | **Unlocked folders** while open: `{folder}/upriv-unlocked/{vault_id}/`, from a list per device: the app's (rows, and Beside the data folder where the person put it) and each vault's (rows and As App settings). Each unlock uses the first folder of the list that works, and an open vault keeps the folder it opened with. A toast says where the files are only when that is another folder than last time. Not created at init. See `.agent/AGENT.md`. | P0 |
| RF-12b | **Devices:** each list keeps one group per device (machine or phone, keyed by an ID derived from the OS machine ID, and shown with a data-folder nickname or a system label and stable number, followed by a short ID tag), so a data folder carried between machines finds each machine's own folders. Other devices' groups show collapsed, with text edits, only when another device has a group in that list. A group stays when its folders are deleted; Remove device takes it on Save (marked until then, with Undo), and only that list's setting goes: the device keeps working with the defaults | P1 |
| RF-12c | Desktop writers use `~` for the account home and, on Linux, `/media/~` or `/run/media/~` for the account component. The owning device resolves its own markers for use. Another device's rows are text here, used only on their own device; nothing copies them into this device's list. A marker alone grants no access. Folder names below it, nicknames and device tags can identify a person. Logs omit nicknames and OS details. Whole-folder ZIPs keep the session log directory empty unless Include logs is on, and exclude their own pending operation. Existing archives and custom files can contain personal information. | P1 |
| RF-13 | Discover vaults by listing `.upriv/vaults/<id>/vault_settings.toml` | P0 |
| RF-14 | Open/close vaults **independently** (several open at once) | P1 |
| RF-15 | **Unique `vault_id`:** the folder form of the name, for `vaults/<vault_id>/`, the vault's folder under `upriv-backups/` and `upriv-unlocked/`, and the vault folder inside an export; `display_name` for UI / export file name | P0 |
| RF-15b | **Validate `display_name`:** reject `\ / : * ? " < > \|`, controls, empty, trailing space/`.`, reserved Windows stems, length > 64; allow every other character, spaces and emoji included. A group name has the same rules. A vault's name is also refused when its folder would be Upriv's own (`upriv-backups`, `upriv-unlocked`) or a Windows device name | P0 |
| RF-15c | **`vault_id` from the name:** it keeps every character of `display_name` it can and changes one only where a system would hide it, refuse it, or take two for one: lowercase, accents off the letters A to Z, a space or a dot at the start → `-`, an emoji → `_`, characters nobody sees left out (SDD §3.2.1). The same id on every system. The files Upriv names after the person's text (exports, named backups, the data folder's `.zip`) write an emoji as `_` too | P0 |
| RF-15d | **Export:** On Android, both readable formats accept any writable folder the picker grants outside Upriv data. A stop or failure attempts to remove the verified partial immediately. If removal cannot be confirmed, the app asks the person to check the folder and delete the incomplete file. The format warning explains how to do this after a crash. These exports leave no startup cleanup record. Each available option (`.zip` of encrypted `store/`, `.7z`, or plain-text `.zip`) has its own folder field, chosen before Export and kept for the session; the file is `{display_name}-upriv.zip`, `{display_name}-sevenzip.7z`, or `{display_name}-plain-text.zip` in that folder, with characters a system refuses replaced in the file name only; a file already using that name is never replaced: the export gets the next free number after an underscore (`{display_name}-upriv_2.zip`) and the toast names it; source `display_name` unchanged. Inside, an outer folder named like the file holds the vault in a folder named after its `vault_id` (with optional `.upriv-meta/` beside the vault folder inside that outer folder). An import names the new vault after the name the file's settings carry, or after its vault folder when it carries none, so the file can be renamed freely, unzipped, or zipped again. The `.7z` option asks for the vault password, then for the `.7z`'s: the vault's (the default), a new one the user types and confirms, or **No password**, which marks the whole option Insecure with a warning and follows RF-15e's rules for the unfinished file | P1 |
| RF-15e | **Plain-text `.zip` export:** a third export option below `.7z`, marked Insecure on a red card that explains the file is readable by anyone who gets it. It asks for the vault password and a folder, and has the same progress and Stop as the other exports. `{display_name}-plain-text.zip` holds its package, `{display_name}-plain-text/{vault_id}/`, with the vault's files directly inside (and optional `.upriv-meta/` beside `{vault_id}/`). On Android the partial follows RF-15d. On desktop a stop or a failure answers at once and wipes the unfinished file behind it; a normal quit waits for that wipe, and the launch after a crash or immediate shutdown wipes what is left. Purpose: a person who has the password can always take their data out | P1 |
| RF-15f | **`.upriv-meta/`:** a `.7z` and a plain-text `.zip` may carry the vault's settings (`vault_settings.toml`, with `export.json` naming its unlock effort; without the vault's folder lists, see RF-15g) and file manager workspace (`.upriv-workspace.json`) in this folder, beside the folder that holds the vault's files, with a `README.md`. Each has an export toggle, on by default. The create wizard has a matching switch, on by default, and applies what the file carries; a new vault never keeps the folder. A `.zip`, a vault's folder, and a `.7z` with no password are read when they are picked. A `.7z` with a password is read when its password test passes, so the input fields it can fill stay locked until then, with a notice, while their steps and sections stay open. Importing works with any of this missing. A backup carries the same folder at its root, beside `{vault_id}/`, holding `upriv-backup.json` (the time it was written), which makes it a backup | P1 |
| RF-15g | Individual vault and backup exports omit device folder lists. Whole data folder copies retain device settings. | P1 |
| RF-15h | Encrypted vault ZIP and data folder exports offer no backups (default), the folder in use per vault, or all known backup folders. The preview shows paths, counts and sizes. Skipping unavailable folders requires explicit consent. The store ZIP holds unchanged ciphertext ZIPs directly under `<stem>/upriv-backups/` beside the vault folder. Name collisions take numbered suffixes. Import checks vault identity and places accepted backups in `saves/` of the first folder of the new vault’s backup lists that works, without replacing files. The wizard explains the destination when bringing backups. The data folder copy puts backups in `<name>/Upriv/upriv-backups/<id>/saves/` and clears rotation history while retaining unfinished deletes. | P1 |
| RF-15i | **Import into a new vault.** The person chooses one file or one folder, and the Source step says what it is before anything is made. An Upriv vault comes in as a vault, with its settings and its password, whether it is an export, a backup, either of them unzipped, a vault's folder in a data folder, or its `store/` alone. When other items were chosen with it, **Import only the vault** (on) leaves them out; off, everything goes in as ordinary files. More than one vault, a data folder, and a vault inside a `.7z` go in as ordinary files, and the step says how to bring the vault in instead. Any other file or folder is encrypted into the new vault, a `.zip` or a `.7z` unpacked first while **Extract** is on. A `.zip` or a `.7z` that unpacks to far more than its size is asked about before anything is made. Damage costs only what it touches: a vault with damaged parts comes in, the toast counts them, and the first unlock marks their files; a damaged archive leaves out the files it lost and names them. Only a vault or the package of an export suggests a name; plain files, folders, and ordinary archives leave it to the person | P0 |
| RF-15j | **`[vault] order`:** optional non-negative integer in `vault_settings.toml`; vault list sorted ascending by `order`, tie-break by `display_name`; editable in vault settings and via drag-and-drop on list | P1 |
| RF-15k | **One rule for every import of files and folders** (a new vault from a file or folder, the import into a closed vault, the file manager's import): it never pauses to ask, opens no file before its copy, and never redoes work. Before anything is made or unlocked, the walk lists names, kinds, and sizes and asks one question about everything that cannot be imported (Cancel, or Import without them; only Close when nothing else was chosen), and the data folder's drive must hold the rest: a file larger than it, or a vault, holds as one file is one of those items, and a total that does not fit refuses the import. The files go in several at a time, each durable as it lands. A file that cannot be read once its copy began is left out while the rest goes on, tried once more after the rest, then named in an end window (a folder none of whose files got in is one line; up to 1,000 lines, with a count of the rest) and counted in the toast. A stop names the files already left out, without that second try. A write into the vault that fails ends the import as Stop does, keeping what got in, and so does the item a new vault is made from no longer answering; among several items chosen into a vault, one that no longer answers keeps only its own files out. A file another program wrote to while it was read goes in and is counted, and the toast says to import again what was in use. A `.7z` and a `.zip` of files keep to the same rule with what their own list of files says, except that a file whose data is damaged is not tried again | P0 |
| RF-15l | **Import** (More options of a closed vault) opens the Import into vault window: the vault's password above the choice, several files and folders at once (two buttons, and a drop on desktop) in a list where each can be taken off, a line saying each lands in the vault's top folder, beside its `README.md`, under its own name or a numbered one (`Photos_2`) when that name is taken, and **Back up when it ends** (on when the vault's backups are on, off when they are off; on, the close writes a backup also when the vault's backups are off). Items the walk finds are asked about before the unlock, so a blocked import unlocks nothing. While it runs the row reads Importing… with its elapsed time and Stop, and the vault never shows as open. Stop and fatal errors preserve imported files and close without a backup. A completed import with unreadable items still honors the backup choice. A crash is an unclean close; nothing deletes the vault | P1 |
| RF-15m | **Names every system holds:** every import (archives, the file manager, and a phone's picked folder included) gives each file and folder a name Linux, Windows, macOS, and Android all hold, so a vault made on one opens on the others and its files come back out under the same names: characters a system refuses become `_`, trailing spaces and dots go, a Windows device name (`aux.txt`) takes `_`, and a name past 255 bytes is cut, keeping its extension. A name taken in its folder takes the next free number (`photo_2.jpg`); a folder joins the folder of its name. No item is refused for its name, and the toast counts the names changed | P0 |
| RF-16 | A create, an import, and a rename refuse a `display_name` that makes the folder of another vault ("Fótos" beside "Fotos"), of a folder of another vault's backups that still has that vault's old name, or of a folder already in `upriv-backups/`. The field says which as the person types (for a folder of backups, once the name is confirmed and the folder could not take its vault's name), and core refuses it again (`vault_name_taken`). No number is ever added to a taken name | P0 |
| RF-17 | Require `vaults/<id>/vault_settings.toml` with `[vault].id` equal to the folder name | P0 |

### 3.2 Settings

| ID | Requirement | Priority |
|----|-----------|------------|
| RF-20 | `app_settings.toml` (`format_version`, `[ui]`, and the sections of SDD §3.1); the `.upriv` folder is the Upriv marker | P0 |
| RF-21 | `vaults/<id>/vault_settings.toml` per vault (security, 7z, backup, auto-close) — **editable after creation** | P0 |
| RF-22 | Secure defaults if settings files are missing (`[seven_zip] compression = "none"`, etc.) | P0 |
| RF-24 | Never persist password in plaintext in vault files | P0 |
| RF-24b | **Vault name guidance:** `display_name` is stored in plaintext in `vault_settings.toml` and appears in folder names, exports, and backups; Create Vault (detailed) and Vault Settings (concise) advise choosing a discreet name that does not reveal what the vault holds. Create Vault also says that the name becomes the vault's `id` | P1 |
| RF-58 | **Change password** (vault settings): current + new + confirm; vault must be **closed**. A job: verify the current password, write a backup zip into `saves/` first when **Back up first** is on and there is room (never required; the row shows it as backing up, and the Backups window shows its bar with a Stop that ends only that zip), make a new key, and rewrite every file with it batch by batch, then make every file's key copy the new header's. Afterwards nothing in the vault opens with the old password and the vault holds one key. The window shows the step, bar, elapsed time, and Stop; a stop keeps the old password; after a crash the new password opens the vault and **Finish** rewrites what is left. The same password is rejected. **Unlock effort** (`vault_change_kdf`) is its own closed-vault job: a new memory to open (32 MiB to 8 GiB) and passes (1 to 64), the same password; the keys stay, every key copy is updated, no backup is written | P1 |
| RF-59 | On change password: **warn** (`warning.password_change_backups`) that existing backups keep the **previous** password(s) and show the vault as it was; `store/` and **future** backups use the new password. The Backups window marks backups that open with less effort than the vault (less memory or fewer passes, `weakerUnlock`) or with more (`strongerUnlock`), or whose password generation (`differentPassword`, read from `vault.header`'s `since`) differs from the vault, without exposing any password | P1 |
| RF-60 | **Password weakness notice** under every new password (create wizard, change password, and a `.7z` export's new password), and in the option that reuses one, which then also reads Insecure (Same as the .7z in the create wizard, once the `.7z`'s test passed; Same as the vault's in a `.7z` export): a line in the error color saying what is objectively wrong (too short, too predictable or one word with a number or symbol, built on a common word, built on the vault's own public text, or too close to the current password). Every password field, new or not, except the one that confirms a new password, also says in a neutral line when the password holds a space, and whether it is at the start or the end, in the middle, or both. Each line goes away once it no longer holds. Upriv does not rate passwords: no score, no levels, no "strong". Any password is accepted, spaces included and never trimmed: pressing Create vault with a weak one shows the same line in the footer, and the next press creates the vault. An insecure export (a weak `.7z` password, or no encryption at all) asks for a second press the same way. The check is Upriv's own code with no third-party data, runs in the UI, and keeps nothing (SDD §3.2.3b) | P1 |
| RF-60b | **Random password generator & password copy:** every screen that creates a new password (create wizard, change password, and `.7z` export's "A new password") offers a Generate action powered by `upriv-core` (`password_generate`, OS CSPRNG): configurable default lengths in App settings → Passwords (`[passwords]` in `app_settings.toml`, 12–128 characters; defaults 18 for vaults and 20 for `.7z` exports, with live entropy estimate in bits and an explanation of the generator and OS CSPRNG), drawn from a 69-character ASCII alphabet excluding whitespace, quotes, slashes, brackets, `,`, `.`, and visually ambiguous characters (`0`, `O`, `1`, `l`, `I`), with all four character classes represented. Generating fills only the primary password field, leaves it hidden, and clears the confirmation field so the user confirms by typing or copying it. Every filled password field displays an inline Copy action (alongside Show/Hide), and copying from the keyboard works on desktop also while it is hidden. Both copy through `clipboard_write_sensitive` (sensitive mark, always-on timed auto-clear configured in `[passwords].clipboard_clear_seconds` 10–600 s, default 120 s, and desktop quit clear) | P1 |
| RF-25 | **Vault settings editable at any time** (app UI or edit `vaults/<id>/vault_settings.toml`) — not a "create and never change" model | P0 |
| RF-26 | Each operation reads the TOML it needs from disk, so an edit made outside the app applies on the next read | P0 |
| RF-27 | `[backup]` and `[security]` apply on the next close; `[seven_zip]` on the next `.7z` export. `[auto_close]` is read again while open (about 15 s) and keeps the current idle clock. `[clipboard]` applies immediately to an open vault's active timer and on the next copy | P0 |
| RF-28 | Changing `id` requires **explicit migration** (vault closed); silent rename forbidden with an open session | P1 |

**Product principle:** creating a vault defines initial layout; **behavior options** (`.7z` compression, backup, auto-close) can **change** for the vault's whole life.

### 3.3 Security and UX

| ID | Requirement | Priority |
|----|-----------|------------|
| RF-30 | Session keys in RAM while open; zero on close. Lock does not ask for the password | P0 |
| RF-31 | Conservative `.7z` export defaults: AES-256, encrypted file names (`encrypt_file_names = true`), blocks of up to 64 MiB (a larger file gets its own block), one random salt per archive, each block and the header with its own random IV, and a key that takes 2^24 SHA-256 rounds | P0 |
| RF-31b | Per vault: `.7z` export compression `[seven_zip] compression` — **none / low / medium / high** (none stores the files as they are; low, medium, and high are LZMA2 levels 1, 5, and 9); **default none** | P1 |
| RF-32 | Warning on exit with vault open | P1 |
| RF-33 | Session keys stay in RAM. Lock flushes with those keys | P0 |
| RF-35 | **Auto-close per vault:** `[auto_close]` in `vaults/<id>/vault_settings.toml` | P1 |
| RF-36 | Auto-close after `idle_minutes` with no activity inside Upriv. The clock is the device time. The interval is 1 to 1440 minutes. One vault failing does not reset the others | P1 |
| RF-37 | Activity that resets the clock is input inside Upriv, and audio or video playing in its file manager. Focus, returning to the app, paused playback, and edits in the mounted folder do not reset it | P1 |
| RF-38 | One notice 60 seconds before idle auto-close (30 seconds when idle is 1 minute), which leaves full screen so it shows. Fixed; not a vault setting | P2 |
| RF-39 | Auto-close uses the same close as a user close: flush `store/`, unmount, drop the session. No `.7z` pack | P0 |
| RF-40 | Global default: `enabled = false` if section missing | P0 |
| RF-41 | `plain_text` close and discard overwrite the plaintext folder before delete | P1 |
| RF-42 | Plaintext close does that overwrite; only Close now (RF-42b) skips it. Pass count is a hidden default of 1, not a screen | P1 |
| RF-42b | **Close now** closes one open vault with no backup, from More options below Backups, on desktop and mobile. `store/` is sealed, the keys dropped, and the mount released. A `plain_text` folder gets no closing pass and no overwrite: changes the vault has not saved are lost, and file bytes stay on the disk until it reuses the space. What waits to be overwritten (RF-44b) is removed with no overwrite, and the old parts of edited files wait for the next normal close; its window says so while the vault's Overwriting mode overwrites, and the quit's always does. It asks first (global setting, on by default, with Don't ask again); an unsaved editor tab always asks. A close already running or waiting offers it in the same menu: what is left of the final sync, the overwriting, the backup, and the overwrite stops, and the seal finishes. The quit dialog offers the same close for every open vault, limited to 30 s | P1 |
| RF-43 | Wipe also on recovery **Delete the folder** (`plain_text`). The wipe runs on the row as **Recovering…** with its elapsed time and **Stop**, with no time limit; the rest of the app stays usable | P1 |
| RF-43b | **Only files I choose** (`plain_files`, default on) on the plain-text option, in create and on the Storage screen, changes only with the vault closed and its password (RF-43e). On: the folder starts empty on every open; **Send to folder** and **Remove from folder** in the file manager move a file or a whole folder in and out, and each explorer row shows what the folder holds. Off: every open writes the whole vault there. Other apps see only what is in the folder. | P1 |
| RF-43c | The file manager explorer finds files and folders by name at any depth, in both storage modes, on desktop and mobile. It shows the first 2,000 matches, and says when more match so the person types more. The search button, right after the Explorer label and apart from the other buttons, opens and closes the search bar. The bar starts closed. Each vault's layout remembers the bar and the search text, also across closing and reopening the vault. The search keeps filtering the explorer while the bar is closed, and the button says so. Folders in the results collapse and open for that search only; that is never saved and leaves the vault's expanded folders as they were. | P2 |
| RF-43d | A file the viewer cannot hold (over the preview cap, or more than free RAM holds) opens from the disk instead on `plain_text`: when the person opens it, a vault of chosen files sends it to the folder, and the notice offers **Show in unlocked folder**. A tab restored with the vault writes nothing until the person presses **Send to folder**. An `encrypted` vault never writes plaintext for this; with a mounted folder the notice offers that folder. | P2 |
| RF-43e | **Storage** screen of vault settings (under More options of the row's Settings menu, after Unlock effort): Encrypted or Plain text, **Only files I choose** under Plain text with a note naming the folder its files would be written to on this device (and the removable, network, or cloud warning), and the vault's password. The vault must be closed; the change is a job with its progress and Stop until its last step, and it converts no file. The mode and Only files I choose are sealed in the vault's index; `vault_settings.toml` holds a copy, and editing that copy never turns plain text on: when the two differ, the next open opens the vault encrypted, mounts no unlocked folder, sets both back to Encrypted with the vault's encrypted unlocked folder switch off, and says so in a toast. A missing or unknown value reads as Encrypted and never keeps the vault from listing or opening. The unlock window names the folder before the password: a plain-text vault's always, an encrypted vault's on desktop while its folder is on. A vault copied from a store `.zip`, a vault's folder, or a backup keeps its mode, shown locked in the wizard; a rebuild of the tree opens encrypted. | P1 |
| RF-43f | **A drive never deletes files for the person:** a copy in the folder counts as the person's work only once the drive holds it, nothing is read from a folder whose drive went away or was replaced, and when most of the folder is gone or empty at once the vault keeps its files until the person answers: **Put them back** or **Do the same in the vault**. A lock with no answer keeps them, and says how many | P0 |
| RF-44 | Document limit: SSD/flash **do not** guarantee physical wipe in exception mode | P1 |
| RF-44b | **Overwriting**, in **Privacy**, the last section of vault settings and of the create wizard's Settings step (filled from a carried `vault_settings.toml`), sets how the vault lets go of data: files and folders deleted in the file manager or the unlocked folder, Unclaimed data deleted for good, the old versions of edited files, and the old backups a close replaces. **Overwrite the keys** (default) overwrites the parts that open them at the delete itself, so what stays cannot be read, even with the password; the old parts of edited files are overwritten when the vault closes. **Don't overwrite** removes them as they are and tracks nothing for later. **Overwrite everything** (Not recommended: it wears SSDs and flash drives without reaching every copy; meant for hard drives) does the same, then overwrites every byte of what was deleted when the vault closes, and every byte of each old backup it replaces. A delete in the file manager that runs past a second shows **Deleting files…** with its elapsed time and **Stop**; after a Stop the rest is overwritten when the vault closes. The close shows **Overwriting…** on the row while it overwrites, with no key in RAM. The Backups window's delete follows the setting and names it, with no choice. Delete vault preselects the vault setting. Delete data folder has its own choice starting at **Overwrite the keys**. **Hide file sizes** (on by default, below the section's note) rounds each stored file's size so its exact size does not show, from the next open. A plain-text vault's section adds one line: its folder is overwritten in full at every close, whatever is chosen. Vault Info shows both settings and what waits to be overwritten. The setting can change at any time | P1 |
| RF-44c | **Overwrite files** in the vault list header’s More options works on any file or folder. Select local files or folders, or drop them on desktop. A preview shows the originals, file count and sizes. Only a real obstacle keeps an item: no permission, a drive that takes no writes or has no room, a file in use by another program or by Upriv, a device, another drive inside a chosen folder, or the whole home folder. The window names each item that stays with its reason, before and after the pass, and the rest goes. A selection that holds vaults or backups of Upriv shows a vault loss warning with their places. A link is deleted and its target stays. The window counts files that also have a name outside the selection, whose content is lost there too. Confirm irreversible loss before **Overwrite and delete**. Stop can leave a partially overwritten file. Refuse a changed selection. SSDs, flash storage, snapshots and backups can retain copies. | P1 |
| RF-45 | (`encrypted`) Flush / export `.7z` using **logical content stream** (do not pack `.enc` blobs; no plaintext temp) | P0 |
| RF-46 | (`encrypted`) After reboot: reopen requires password; data preserved in `store/` | P0 |
| RF-47 | **`persistence.json`** per vault: last OK close timestamp; content identity lives in `vault.header` | P0 |
| RF-48 | Unclean close: an encrypted vault reads Locked, and its unlock window says in one line that it was not locked normally. Recovery UI: a leftover plaintext folder shows a warning, and **Delete the folder** wipes it. Create-from-backup is via Backups / New vault when the header is dead. No silent overwrite; no fake archive-vs-store compare | P0 |
| RF-48b | **Rebuild from its own data:** when neither header file or neither index file opens, or both of either are gone, the unlock window says the files are still there and offers the rebuild with the password typed. A lost header is read back from the key copy each blob carries. It runs on the row as **Recovering…** with its elapsed time and **Stop**, with no time limit. A copy of `store/` as it is is pinned in Backups first; with no room for it, or when it fails, the rebuild goes on without it and says why. Each file comes back from the newer of the record its blob carries and the newest backup that names it, as the last close (or the save that made it) left it; folders and empty files come back from the newest backup; a blob nothing places is left unclaimed, for review in the file manager. Once it lands the vault opens with the same password, ready to use, and a toast reports the files placed and those left unclaimed. The review window of Unclaimed data, laid out like Backups, puts back or deletes one item or every chosen one (select all). Never automatic; refused while a header and an index open together | P1 |
| RF-49 | An encrypted vault's unlocked folder is a **virtual mount only** — forbid plaintext persistence on HD; automated tests | P0 |
| RF-49b | **Write-through:** every write via mount puts its encrypted chunk in `store/` at once; the index naming it, and the files, folders, and sizes made through the mount, is sealed on `fsync`, with any other change, after 64 MiB of pending writes, and within about 2 s otherwise. Closing a file seals nothing of its own. What the user saves never waits for vault close; a crash loses at most the changes of the last 2 s that no `fsync` sealed | P0 |
| RF-50 | Export `.7z`: in-process `sevenz-rust2` pack of logical content, streamed from `store/` one chunk at a time, with progress. Fail with insufficient RAM instead of a plaintext temp | P1 |
| RF-51 | **Minimize swap** of session data buffers (`mlock` / per-OS policies where supported) | P1 |
| RF-52 | Who can open an encrypted vault's files while it is open is its unlocked folder switch. Off keeps them in Upriv. If FUSE or WinFsp is missing, selecting On offers a separate Install button. Only that button requests installation. The Linux packages leave FUSE optional. A missing driver keeps the vault in Upriv on this computer without changing the shared switch. The option reports whether Upriv can use the driver after the request. On is a folder on this computer; apps of the account that opened the vault that can see that path can read the files, and other accounts cannot, apart from Windows' administrators. No separate copy-out block | P1 |
| RF-52b | **Sensitive clipboard & timed auto-clear:** text copied in a vault's file manager (`vault_fs_clipboard_write`) and passwords copied from a filled password field (`clipboard_write_sensitive`) go on the system clipboard with the system's sensitive mark where the system lets Upriv write it (Windows: kept out of clipboard history, cloud sync, and clipboard monitors; Linux: kept out of clipboard managers' history; Android 13 and later: dots in the copy preview). Per-vault `[clipboard]` settings (`enabled`, default `true`; `clear_minutes`, default `2`, 1–1440) clear a vault's copy automatically after the configured time; turning it off disables only the timer while closing the vault always clears its copy. Passwords copied from password fields always clear automatically after `[passwords].clipboard_clear_seconds` (10–600 s, default 120 s; always enabled) and when Upriv quits on desktop. Clearing happens only while the clipboard still holds that copy, and re-checks on desktop wake and Android foreground return. Elsewhere (macOS, Expo Go) copies work unmarked without auto-clear. Copies the OS makes on its own (press and hold on Android, PDF selection on Android) stay as the OS makes them. Samsung's keyboard keeps marked copies in its own history, which no app can clear. Help, App settings → Passwords, and vault settings state platform limitations plainly | P1 |
| RF-53 | **Lock = close** for both modes → **`closed`** (`store/` at rest). **`plain_text`** also wipes its unlocked folder. | P0 |
| RF-53b | **`persistence.json`:** what the last close recorded; it never marks a vault open. Session is runtime: `"open" \| "closing" \| "recovery"`. UI `vault.status.unlocked` = runtime only | P0 |
| RF-53c | Lock UI is **`action.lock` / `action.close` only** | P0 |
| RF-54 | **Lockfile** `runtime/<id>.lock` while a vault is open, and while work on a closed vault runs (a password change, an export, a rename, a delete); an open in another process waits, queued and stoppable, until that process lets go; other work on the vault refuses meanwhile | P1 |
| RF-55 | Crypto primitives: Argon2id + AEAD (e.g. XChaCha20-Poly1305); protected names/paths. Argon2id runs on exactly 4 lanes, with the **Unlock effort** chosen at create: **Memory to unlock**, 32 MiB to 8 GiB (128 MiB, 256 MiB, 1 GiB, or another amount, with Auto, MiB or GiB. Auto reads up to 31 as GiB and from 32 as MiB), and **Passes**, 1 to 64 (4, 8, 16, or another number); default 256 MiB and 8 passes. Each option says what a guess costs and what opening takes, never which device to use. The unlock window names the vault's effort before the password, and an unlock without enough free memory says how much it needs and how much is free | P0 |
| RF-56 | **Backups** UI per vault: list the backups as one collapsible section per folder (the one used last, the default folder, then the others, dimmed), each loading on its own and titled by its folder's name, holding that folder's pinned backups and then its rotating ones, each with its own select-all for the whole folder and shown only when it holds a backup or cannot be reached (then with Retry and Forget); each section shows its folder with a button to open it in the OS file manager (the tree's name and the Files app on a phone), naming a backup, metadata, export into a chosen folder with visible progress and a stop (one zip, or one zip of several), moving one backup or several into another folder of this device's lists (offered by its name, with its path; a pinned backup stays pinned, a backup already there is left alone, on one drive the zip is only renamed, elsewhere a source goes only after its copy compares byte for byte, and the folder in use does not change), delete (the confirmation names each backup it removes), **create new vault from backup** (does not replace the source vault) | P1 |
| RF-57 | **Real states:** `open` only with active session; `closed` = `store/` at rest | P0 |

### 3.4 Rest, identity, lock, backups

At rest the vault body is **`store/`** (`header/vault.header`, `header/vault.header.copy`, encrypted `index/` + `data/` chunks). **Lock = close:** flush the session into `store/`. `store/` is the only body at rest.

**Identity:** AEAD AAD binds a **content identity** stored in `vault.header` (copied with backups), not the registry folder id. Forking a backup into a new list row must not rewrite ciphertext.

`persistence.json` holds what the last close recorded; it never marks a vault open. Session is runtime: `"open" | "closing" | "recovery"`. UI `vault.status.unlocked` = runtime only.

**`closed` means:**

1. No active session (lockfile gone)
2. Ciphertext lives in `vaults/<id>/store/`
3. `plain_text` unlocked folder wiped if that mode was used

**During `open`:** write-through puts each write's ciphertext in `store/` at once and seals it on `fsync`, with any other change, or within about 2 s (RF-49b). UI state = **`vault.status.unlocked`** (runtime).

**After OK close:** session keys dropped; `store/` is the rest body.

**Backups:** `rotating/<stamp>-<id>.zip` (`saves/<stamp>-<id>.zip` once pinned, `saves/<name>.zip` once named) in a vault's backup folder is a **Stored zip of `store/`** in one folder named after the vault's id (no zip password), with `.upriv-meta/upriv-backup.json` beside that folder holding the time it was written. Upriv knows a backup by what it holds, never by its file name, so a backup renamed outside Upriv stays one. Where a long folder path would take the whole past Windows' path limit, on every system, the id in the file name is cut, or left out (`<stamp>.zip`), so the zip can always be opened, copied, and unpacked. Create-from-backup unpacks that snapshot into a **new** vault — never in-place restore. Export copies one `.zip` into a chosen folder, or bundles several snapshot zips into one file.

**Export** is a separate action (files stay **outside** `.upriv`): `{display_name}-upriv.zip` of `store/` (Recommended) or `{display_name}-sevenzip.7z` (Plan B).

**Rules:**

| Situation | State / action |
|----------|----------------|
| Active session (lock + mount / in-app FM) | `open` (runtime) |
| OK close | `closed` (`store/` at rest) |
| Unclean close of an encrypted vault | `closed` (`uncleanClose`) |
| Leftover plaintext folder | **recovery** |

### 3.3.1 Threat: sensitive traces on disk

While a vault is **open**, plaintext exists only in **session RAM** (desktop: FUSE/WinFsp; mobile: in-app file manager). On ordinary disk, default mode `encrypted` persists **ciphertext in `store/`** only. Close flushes the session into `store/` (lock = close). Export `.zip` of `store/`, portable `.7z`, or plain-text `.zip` is a **separate** user action; the exported file is not kept in the data folder.

| Mitigated in v1 | Outside app control |
|----------------|-------------------------|
| No persistent plaintext folder in `encrypted` | OS swap/hibernation |
| `store/` always encrypted at rest | External app cache/temp |
| File and folder names encrypted in the store (AES-SIV index; opaque `data/` blobs — forensic tools cannot map blobs to logical paths without the password) | Registry metadata still visible (`display_name`, vault folder id) |
| Password stays in session RAM and is never written to disk | Compromised host (keylogger) |
| Export streams logical content or copies ciphertext; never stages a decrypted tree | Last write if power loss during write |
| Close of `plain_text` overwrites the plaintext folder, then removes it | Old encrypted versions on SSD; file bytes after the person chooses Close now (RF-42b) |
| Deleted files, old versions of edited files, and old backups lose what opens them, even with the password or a copy of the key (Overwriting, RF-44b) | Copies an SSD, a phone, or a file system keeps internally; what the vault let go of in Don't overwrite; what Close now removed with no overwrite; the backups the person keeps |
| Stored file sizes rounded so no exact size shows (Hide file sizes) | The number of files, their dates, each file's rounded size |
| A changed or forged part of `store/` fails its check | A whole older copy of the vault put back, or its readable settings edited, by someone who can write to the disk |
| Swap minimization (RF-51) | 100% anti-swap on all OSes (platform limitation) |

**Encrypted traces on SSD:** do not expose content without the password; with Overwrite the keys, what the vault lets go of does not open even with it. Old ciphertext copies an SSD keeps internally may remain — acceptable for confidentiality, document in UI.

**Exception mode `plain_text`:** plaintext unlocked folder on HD **while open**; mitigation = UI warning + overwrite of that folder on close (RF-41–44), and a record that keeps the folder tracked until it is wiped, proven gone, or forgotten by the person. Never use that path as a helper for `encrypted`.

### 3.5 Platforms

| Release | Platforms | Delivery |
|------|-------------|---------|
| **v1 (`0.1.0`)** | **Linux + Windows** (x86_64; ARM64 if needed) | Electron + Rust; virtual mount — **FUSE** (Linux), **WinFsp** (Windows); `.7z` via `sevenz-rust2` in `upriv-core` |
| **v1 (`0.1.0`)** | **Android** | React Native + `upriv-core` (Rust); OTG vault; single APK; see §3.6 |
| Later | macOS | Electron; platform virtual mount |
| Later | iOS | React Native + `upriv-core`; App Store; same vault layout; no APK on HD |

**Note:** **vault format** (`store/` under `.upriv/vaults/<id>/`) is cross-platform from the start; the **Upriv desktop app** in v1 ships on **Linux and Windows**.

#### 3.5.1 Portable mode (no install)

For a user who does not want to install anything: one file runs Upriv, and the data folder lives beside it.

| ID | Requirement | Priority |
|----|-------------|----------|
| RF-P01 | Windows ships a portable `.exe` (`Upriv-<version>-portable-x64.exe`) and Linux an AppImage (`Upriv-<version>-linux-<arch>.AppImage`). Each runs from wherever it is copied — an external HD included — with no installer and no admin rights | P0 |
| RF-P02 | The data folder is created on first run in a folder named Upriv beside that file (`Upriv/.upriv/`), or opened as-is when a `.upriv/` is already beside the file or in that Upriv folder. Moving the drive to another computer and running the same file opens the same vaults | P0 |
| RF-P03 | The portable `.exe` and the AppImage can sit side by side at the root of one drive and share the same data folder | P0 |
| RF-P04 | A folder that cannot be written (read-only drive) falls back to the user-data folder of that computer | P1 |
| RF-P05 | The portable `.exe` carries the WinFsp installer, as the setup does; it asks only when encrypted vaults' unlocked folders are turned on, or when an encrypted vault's unlocked folder finds the driver missing | P1 |
| RF-P06 | macOS has no portable build: the `.app` is always installed, with data under Application Support | — |

The installed packages (`.deb`, Windows setup) keep the data folder in the user-data folder instead. Either kind can switch to another folder in **gear menu → Data folder**. Updating or uninstalling on Windows deletes only the program's own files from the install folder: a data folder, a backup folder, or anything else kept there stays. A data folder there (a portable copy installed over: `.upriv/` beside the program or in its Upriv folder) opens where it is, as Default, while the user-data folder holds neither a data folder nor the data folder list; otherwise the user-data folder is Default. Upriv never moves a data folder on a computer.

The Linux packages run on glibc 2.28 and newer (Debian 10, Ubuntu 20.04, RHEL 8, and later). The `.deb` keeps Chromium's sandbox everywhere. The AppImage keeps it where the system lets a user create user namespaces; on Ubuntu 23.10 and later (24.04 LTS included), whose AppArmor blocks them, the AppImage runs without Chromium's sandbox, so the `.deb` is the package to install there.

The Windows packages run on Windows 10 and newer, 64-bit. Windows 7, 8, and 8.1 cannot start them: Electron and Rust both need Windows 10.

### 3.6 Android — specific requirements

| ID | Requirement | Priority |
|----|-----------|------------|
| RF-A01 | App installed via APK (a copy kept on the HD, or another source), on Android 9 (API 28) or newer | P0 |
| RF-A02 | First run: confirm Documents via **SAF** (`ACTION_OPEN_DOCUMENT_TREE`) and create `Documents/Upriv` inside the grant, or pick another folder; persist with `takePersistableUriPermission` | P0 |
| RF-A03 | Identify data folder by `.upriv/app_settings.toml`; identify a vault by `.upriv/vaults/<id>/` (`store/` at rest) | P0 |
| RF-A04 | Encrypted open creates no folder. `plain_text` puts its plaintext folder at the chosen place **on the vault volume**, never in the private app folder | P0 |
| RF-A05 | The **in-app file manager** is the editor. **Open unlocked folder** and the folder buttons hand a folder to the system Files app (chooser) | P0 |
| RF-A06 | Same open/close/recovery cycle as desktop | P0 |
| RF-A07 | Remember the data folder grant in the private app folder — **outside** the vault folder | P1 |
| RF-A08 | A volume that stops answering shows the reconnect screen (`unreachable`); a session lost with it is an unclean close, which the next unlock window says | P1 |
| RF-A09 | Plan B: user-exported `{display_name}-sevenzip.7z` opens with ZArchiver / similar without Upriv (an export, not rest) | P0 |
| RF-A10 | Do not support "portable app" as extracted APK folder on HD (APK → install only) | — |
| RF-A11 | From Android 13, the recent apps screen shows no picture of Upriv's window; screenshots and screen recording stay allowed. Earlier Android keeps the picture, since only `FLAG_SECURE`, which blocks screenshots too, would hide it | P1 |

**Android UX summary**

| Step | Behavior |
|-------|----------------|
| Install | Tap APK → Package Installer → app in launcher |
| Link folder | Once: confirm Documents (Upriv creates `Upriv` inside) or pick another folder |
| Open | Password → in-app file manager; plaintext only in RAM (`encrypted`) |
| Edit | In-app file manager |
| Close | Flush the session into `store/`; `plain_text` wipes its folder |

**Accepted product limitations**

- Not every file manager handles "open in this folder" the same; use `Intent.createChooser` and test common apps.
- Paths are **URIs** (`content://`), not `E:\` — core must abstract file access via SAF.
- iOS: same vault layout, but **no** `app/iOS` binary; app only via App Store (a later release).

---

## 3.7 Desktop interface (UX v1 — Linux)

All visible strings use **i18n keys** in `dev/apps/shared/locales/{locale}.json` (default `en`, also `pt-BR` and `es`). See `LOCALE.md`. Buttons and states below map to keys such as `action.lock`, `vault.status.locked`.

General guideline: **simple interface**, **dark theme** by default (`[ui] theme = "dark"` in `.upriv/app_settings.toml`). No separate welcome screens — on app open, user sees **immediately** the **centered** vault list.

**Brand / logo (wordmark exports):** three fixed colors — white `#FFFFFF`, black `#000000`, navy `#0B0E1E` — as `.svg` / `.png` in `dev/docs/brand/` (see SDD §8.2.1).

### 3.7.1 Main screen — vault list

Each vault is a **row** with:

Vault rows are ordered by **`[vault] order`** in `vault_settings.toml` (ascending; lower = higher on screen). Vaults without `order` appear after those with an explicit value; tie-break by `display_name`.

**Changing order (UI):**

1. **Vault settings** (`action.settings`): edit **`order`** in the `[vault]` section (numeric field); save writes `vault_settings.toml`.
2. **Drag-and-drop (preferred):** on the vault list, **press and hold** a row (or its drag handle), then **drag up or down** to the desired position. On drop, the app reassigns `order` on all affected vaults and persists to each `vault_settings.toml` (atomic write). List updates immediately.

Drag must not trigger the row click or action buttons — use a dedicated grab zone on the left (e.g. `⋮⋮` handle beside the status dot) or long-press on the name area; action buttons keep `stopPropagation`.

| Zone | Content |
|------|----------|
| **Left** | Vault name + **status dot** (color per `open` / `closed` / `recovery`) |
| **Right** | Action buttons (order below) |

**Button order (left → right in right area):**

1. **`action.backups`** — opens vault backup list modal.
2. **`action.settings`** — opens the vault's Settings menu: General, Group, and, under More options, Password, Unlock effort, Storage, and Delete vault, each a window of its own (§3.7.3).
3. **`action.lock` / `action.unlock`** — **larger, more prominent** button (primary visual of row). `action.unlock` when closed; `action.lock` when open (starts close).

**Row click (outside buttons):**

- Vault **`open`:** open the vault in the in-app file manager. A row click never locks, stops, or cancels — those stay on the row's own button.
- Vault **`closed`** or **`recovery`:** open Unlock.
- Vault with active work: open that process's modal whenever one exists (opening or waiting open → Unlock; changing password / unlock effort / storage → the matching Settings screen; exporting → Export vault, or Data folder for a data-folder export; backing up or close backup → Backups, or Settings → Password during password-change backup; importing into vault → Import into vault; deleting vault → Delete vault; deleting backups → Backups). Work without its own modal does nothing on a row click.

**Row background / outline color** by persisted or runtime state:

| State | Visual feedback (suggestion) |
|--------|----------------------------|
| `open` | Highlight (e.g. border or background with green/teal tone) |
| `closed` | Neutral (base dark theme) |
| `recovery` | Warning (e.g. orange/red) until resolved |

Left dot uses **same color semantics** as row outline.

### 3.7.2 Modal — backups

Opened by **`action.backups`** on vault row.

- Lists the vault's backups, one collapsible section per folder that holds them (`upriv-backups/<id>/` beside `.upriv/`, and the folders of its backup lists), its pinned ones first.
- Each row: **name**, **date**, size, and a ⋯ menu with what can be done to it; Delete is under its More options. The actions on several chosen backups sit in the footer.
- **Delete backup:** confirmation with text field — user must **type the vault ID and the number of backups** (`<id>_<count>`) to enable delete button.
- **No in-place restore** — user creates a **new vault** from a backup, in the create wizard.

### 3.7.3 Modal — vault settings

Opened by **`action.settings`** on vault row.

- Edits vault `vault_settings.toml` via a **subset** of sections (RF-UI-04, SDD §3.2.3a). **Explicit Save**, one press, enabled only with unsaved edits; closing with unsaved edits prompts **discard all and close**. General stays open once it saved, and its button reads **Saved** until the next edit; Group closes, with a toast. One that fails stays open with the reason.
- **`[vault]` in UI:** `display_name` (with concise guidance advising a discreet name), optional **`order`** (same as drag-and-drop reorder), **`hidden`**. **Not shown:** `id` (the folder form of the name; it changes with it).
- **`[security]` in UI:** the **Privacy** section (RF-44b): `overwrite` (**Overwriting**, under a heading of its own) and, below its note, `hide_sizes` (**Hide file sizes**). Change password is the Password area (vault closed). Plaintext close overwrites the open folder whatever `overwrite` says; only Close now skips that (RF-42b). Every overwrite is one pass of random bytes; nothing configures it.
- **`[seven_zip]` in UI:** `compression` (**none / low / medium / high**) + `encrypt_file_names`.
- **`[storage]` in UI:** nothing under General, and a save never changes it. The mode and **Only files I choose** are the **Storage** screen, under More options of the row's Settings menu (RF-43e), with the password.
- **No delete in vault settings.** **Delete vault** is the last entry under More options of the row's Settings menu, shown only while the vault is closed or in recovery, and opens a window of its own: the person chooses how the files go, starting on the vault's Overwriting setting: **Overwrite the keys** (what stays on the disk cannot be opened, even with the password), **Don't overwrite** (fast, but recoverable with file-recovery tools and the password until the disk reuses the space), or **Overwrite everything** (every byte), with a note that SSDs, phones, and some file systems may keep copies no overwrite reaches; then types the **vault ID** to confirm. The delete (a job) removes the store, the vault's settings, and the backups in the default folder, in that mode. A switch, off by default and always shown (disabled, with a line, while the vault has no backups in other folders; the row learns of new ones from each close and Back up now), removes those too: the vault goes first, then the zips Upriv wrote, then the folders left empty. A drive that cannot be reached does not stop the delete; a toast says the backups stayed. Deletes of vaults and of backups wait in one queue, one at a time. A waiting vault delete can be cancelled from its row or window; while one runs its window shows its bar and elapsed time, and **Delete now** in the row's More options, offered while its mode overwrites, ends it with no overwrite after a confirmation. A delete cut short leaves the row `deleting`, with **Continue** as its main button, in the mode it began with. **Deleting backups** shows the queue, progress, Cancel and Delete now only in Backups. The vault keeps its usual badge with Unlock disabled, and clicking the row opens Backups. The delete continues after the window closes and runs, in the vault's Overwriting mode, which the confirmation names (no choice there), with the phrase `<vault-id>_<count>` to type, while the vault is closed or in recovery; a delete of backups cut short shows only in that window, with Continue and Delete now.

### 3.7.4 Interface requirements (RF-UI)

| ID | Requirement | Priority |
|----|-----------|------------|
| RF-UI-01 | Dark theme by default; simple layout | P0 |
| RF-UI-02 | Initial screen = centered vault list (no separate welcome) | P0 |
| RF-UI-03 | Row: name + status dot; row color by `open`/`closed`/`recovery` | P0 |
| RF-UI-04 | Per-vault settings modal (TOML); delete vault in its own window, with a delete mode and the vault ID to confirm | P0 |
| RF-UI-05 | Backups modal; delete backups only after typing `<vault id>_<count>` | P0 |
| RF-UI-06 | Prominent Lock/Unlock button (larger visual weight than others) | P0 |
| RF-UI-07 | Row click (outside buttons) shows the password window again while the vault opens, and opens the in-app file manager when `open` (it never locks). Otherwise it does what the row's button does when that is Unlock or Stop, and nothing else | P0 |
| RF-UI-08 | **Export** (`action.export_vault`) from the overflow menu. User chooses `.zip` of `store/` (Recommended) or `.7z` | P0 |
| RF-UI-09 | Row buttons do not propagate click to row (stop propagation) | P0 |
| RF-UI-10 | Transient screens: unlock (password), recovery; open/close progress on the **row** (and unlock dialog while open) — **no** blocking full-screen pipeline overlay. Lock has its own optional second press (off by default) and starts the close pipeline and does not ask for the password. **One pipeline at a time** — open/close/create are **queued** (FIFO), and a waiting one says **Queued**. Work the person can stop (open, create, imports, exports, backups, password and Unlock effort change, Delete the folder, the rebuild of a lost index) has no time limit: the row's button becomes **Stop** in its place, two taps here and in all windows while **Press Stop twice** is on (App settings, on by default), and its last step, which always finishes, says so. A close has no Stop; **Close now** hurries it. Long work shows how long it has been running, never an estimate. Every other wait ends after 10 minutes with an error and Retry. Work and saves keep running when the window that started them closes. | P0 |
| RF-UI-10b | Quit asks while work runs or waits; a normal quit waits for it, and **Quit now** hurries every close and quits after its own optional confirmation. While the quit closes vaults, each vault's row and the quit window show its step (Queued…, Closing…, Backing up…, Deleting backups…, Closed). An OS shutdown is Close now. The computer or phone stays awake while work runs or a vault closes. Auto-close of a vault whose files still import into the file manager follows `[auto_close] when_busy`: wait for them (default) or stop the import and close. | P1 |
| RF-UI-11 | **Create vault** modal/wizard, in four steps: Source, Name (with discreet-name guidance), Password with its confirmation, and Settings. Settings holds everything vault settings has for a vault that does not exist yet, each section closed with its choice on its header. **Create vault** is on every step, and works once Source, Name, and Password are done | P0 |
| RF-UI-12 | Unlock screen asks for the vault password (never auto-fill password) | P1 |
| RF-UI-13 | **Reorder vault list:** drag-and-drop rows (press/hold + drag); persist new positions to `[vault] order` in each affected `vault_settings.toml` | P1 |
| RF-UI-14 | Vault settings modal exposes **`order`** field under `[vault]` (alternative to drag-and-drop) | P1 |
| RF-UI-15 | Vault settings: **Save** in one press, only with unsaved edits; close/backdrop/Esc with unsaved edits → confirm **discard all and close**; field visibility per SDD §3.2.3a | P1 |
| RF-UI-16 | Minimized file-manager dock: expand/collapse toggle persists `[ui] file_manager_dock_expanded` on each open/close of the dock list; **not** an App settings field (SDD §3.1) | P1 |
| RF-UI-17 | **Storage mode warnings:** `warning.encrypted_ram` / `warning.plain_text` | P0 |
| RF-UI-18 | **File manager — Save in the menus:** Save on a file with unsaved changes (explorer menu, tab menu, the phone's row menu); Save all ({count}) on a folder, a group, and the tab menu while 2 or more tabs are unsaved; each runs the same save as Ctrl+S | P1 |
| RF-UI-19 | **File manager — group selection:** several explorer rows selected at once, as in VS Code on desktop (Ctrl/⌘, Shift, arrows, Ctrl/⌘+A, Esc, Delete) and through a selection mode with checkboxes and one bar of icons on the phone; a group's menu (Save all, Send to folder / Remove from folder, Copy paths, Delete) and a group's drag act on its top-most items in one call and one seal; the group lives in RAM only (SDD §9.5) | P1 |
| RF-UI-20 | **File manager — PDF tabs:** a `.pdf` opens as pages read by range in RAM (pdf.js; on the phone in a WebView with no cache or file access), never written to a file, with no Save or Print of the viewer's own; page {page} of {count}, zoom, Fit width, text selection and copy; the PDF's own password asked in the pane and kept only by the viewer; each PDF's page and zoom kept per file. No search, outline, clickable links, forms, or print (SDD §9.5) | P1 |
| RF-UI-21 | **File manager — hidden blocks:** in Read, a fenced block whose info string starts with `*` (```` ```* ````, ```` ```*label ````, or ```` ```* label ````, SDD §9.5) shows `********` with an eye to show it and Copy that copies the real text; the leading `*` is dropped from the displayed label; Read's search never finds its text; it is a screen mask, not encryption. The welcome `README.md` carries unlabeled and labeled examples | P1 |
| RF-UI-22 | **File manager — image tabs:** an image opens whole (Fit, never above 100%); the path bar holds zoom − and +, the zoom shown, Fit (pressed again, back to the zoom before), and full screen; Ctrl/⌘+wheel (desktop) or a pinch (phone) zooms around the pointer or the fingers, a drag moves a zoomed image, and a double-click or double tap goes from Fit to a close-up and back. Full screen holds the image and its controls: Esc leaves on desktop; on the phone Back leaves, a tap shows or hides the bar, and the system bars hide. The zoom is not kept. The image is read into RAM, never written to a file (SDD §9.5) | P1 |
| RF-UI-22b | **File manager — saving:** a save keeps the line ending the file has; a file that mixes them gets the one most of its lines use. A file another app changed while it was being edited is never written over without asking: use the file, or save the text typed. A lock with unsaved files names the one that did not save and keeps the vault open. A file that is not text shows a notice instead of an editor | P0 |
| RF-UI-23 | **File manager — audio and video tabs:** video (`.mp4`, `.m4v`, `.mov`, `.mkv`, `.webm`, `.avi`, `.3gp`) and audio (`.mp3`, `.m4a`, `.m4b`, `.aac`, `.flac`, `.wav`, `.ogg`, `.oga`, `.opus`, `.weba`) play by range from RAM, never through a file, a cache, or a download, with the platform player's own controls (Chromium's on desktop, Media3's on Android); a video fills the screen from the path bar; audio, and a video with no picture, play in a compact layout. Each file goes on where it was, in the same session or a later one: the vault's workspace keeps that per file in whole seconds, a file that ended starts at the start, and so does a file that changed while its tab was open. Playback pauses when its file manager is hidden or its tab closes, and on the phone when Upriv leaves the screen, another app takes the sound, or headphones are unplugged; nothing plays in the background, and nothing shows on the lock screen, in the notifications, in the system's media controls, or on another device (no casting, no picture-in-picture). Playing counts as activity for auto-close; paused does not. A file the player cannot play says so and offers Send to folder or Show in unlocked folder; Upriv opens no other player. Screen capture stays allowed (SDD §9.5) | P1 |
| RF-UI-24 | **File manager — Reset workspace**, under More options of an open vault’s Settings menu, asks before discarding drafts, counts unsaved tabs and offers Cancel and Reset. Reset restores the default layout with no tabs, selection, search or expanded folders and clears saved views. Files, session changes and the file manager’s visibility stay intact. Importing files or a layout requiring a newer Upriv blocks Reset with an explanation. | P1 |
| RF-UI-25 | **Menus** show what is used every day and keep the rest under their last row, **More options**, which shows it in its place with the menu open. What runs always shows (SDD §8.2.1) | P1 |
| RF-UI-26 | **Dates and hours:** App settings, General choose whether a date starts with the day (default), the month, or the year, and whether hours are of 24 (default) or of 12 with AM and PM; every screen follows both, with the month by name and four digits for the year, and a narrow vault row writes the date in numbers. What Upriv keeps (logs, records, file names) never changes with them (SDD §8.2.1) | P1 |
| RF-UI-27 | **New vault's note:** a vault made from scratch or from ordinary files starts with a short `README.md`, in the app's language, open in Read: its name, when it was made, and its Unlock effort in a table, how to start, where the originals of an import stay and what erases them, how not to lose access, and a hidden block. Made on a computer, it also says how other programs reach the files: an encrypted vault's names the switch that shows it as a folder, a plain-text one's says it already has a folder. A vault copied as it is, or an import that brings its own `README.md`, gets none. |
| RF-UI-28 | **New versions:** App Info, right after the version, and Help, under Updates, link to Upriv's page on GitHub, where new versions come out. Upriv never looks for them, and opens that page only on a press. |

**External links in Markdown and PDF.** Open ordinary links directly. For suspicious links show the destination and offer Cancel, Open link and a per-vault choice to stop asking. Ask by default and allow restoring the warning in the vault's settings, under General. Check links locally and always block forbidden addresses.

### 3.7.5 File manager — minimized dock

When the user minimizes a per-vault file manager, a **dock** (bottom-right) lists open minimized managers. A single control expands or collapses the chip list. The choice is saved to **`[ui] file_manager_dock_expanded`** in `.upriv/app_settings.toml` **on each toggle** and restored on the next app session. There is **no** separate “keep dock expanded” option in the App settings modal.

---

## 4. Session

Unlock asks for the password once. Session keys stay in RAM. Lock flushes with those keys. Quit or reboot asks again. Change password is a separate flow.

The password string stays in the app after a successful unlock, until lock or quit. A wrong password or a dismissed attempt does not stay.

**Warnings:**

- **RAM capacity:** show **`warning.encrypted_ram`** when `encrypted` (the Storage screen + create wizard). Insufficient memory → open/edit/close may fail (no silent spill to plaintext disk).
- **`plain_text`:** show **`warning.plain_text`** (plaintext while open); radio badge **not recommended**. Lock starts the close immediately and does not ask for the password.

---

## 5. Vault structure (product contract)

```
<data-folder>/
├── Upriv-<version>-portable-x64.exe        # portable Windows app (§3.5.1), when used
├── Upriv-<version>-linux-<arch>.AppImage   # portable Linux app, when used
├── .upriv-data-folders.toml                # the data folder list (app home), once it differs from Default
└── Upriv/                                  # the data folder Upriv makes (a `.upriv` beside the app opens as well)
    ├── README.md                           # what the data folder holds and how to move it
    ├── upriv-unlocked/                     # unlocked folders while open (Beside the data folder)
    │   ├── .upriv-folder.toml              # this folder's ID and name
    │   └── <id>/
    ├── upriv-backups/
    │   ├── .upriv-folder.toml              # this folder's ID
    │   └── <id>/                           # a vault's backups: Stored zips of store/ in <id>/ + .upriv-meta/
    │       ├── rotating/                   # each close's; the oldest are deleted, as its README.md says
    │       └── saves/                      # pinned and named; never deleted on their own
    └── .upriv/
        ├── .upriv-folder.toml              # this data folder's ID and name
        ├── app_settings.toml                   # app settings (format_version = 1)
        ├── state.json                      # open sessions (volatile)
        ├── vault_groups.toml               # vault list groups
        ├── logs/                           # app logs (no vault content)
        ├── runtime/<id>.lock               # one open per vault
        └── vaults/<id>/
            ├── vault_settings.toml                 # [vault] id = folder name, display_name, …
            ├── persistence.json            # what the last close recorded
            └── store/                      # ciphertext: header/, index/, data/
```

**Clean data folder:** beside the portable app files (when used) the user sees one folder, Upriv, holding `README.md`, `.upriv/`, `upriv-backups/` once a vault has a backup there, and `upriv-unlocked/` while a vault is open beside the data folder. A folder the person picks gets its data folder in a folder named Upriv inside it (one that already holds a `.upriv` opens as it is), and Upriv never makes a folder of another name. The folders Upriv makes inside a folder the person added are `upriv-unlocked` and `upriv-backups`. Passwords are never stored.

**Desktop:** the data folder is the folder that holds `.upriv/` (a folder, or a link to one).

**Android:** the data folder is identified by the **SAF URI** of its tree; app installed separately from APK.

---

## 6. Non-functional requirements

| ID | Requirement |
|----|-----------|
| RNF-01 | Typical vault (passwords/docs): open/close in seconds to a few minutes |
| RNF-02 | Comfortable size per vault: up to ~1 GB uncompressed; up to ~3 GB with care on desktop |
| RNF-03 | Single executable per OS (Electron); Windows and Linux also run as one portable file with no install (§3.5.1); no separate `7zz` binary |
| RNF-04 | UTF-8 settings files; the `.upriv/` layout is fixed in code, and the only stored paths are folders the user chose (absolute) |
| RNF-05 | Core code in Rust (`upriv-core`); desktop UI React web + Electron; mobile UI React Native + Rust FFI. UI layers are presentation only — crypto, RAM session, and disk I/O live in Rust. See `ARCHITECTURE.md` |
| RNF-05b | **v1:** desktop app **Linux + Windows**, and an **Android** app; vault format and `.7z` portable from the start |
| RNF-06 | License and dependencies compatible with `sevenz-rust2` |
| RNF-07 | Every package (AppImage, `.deb`, Windows setup and portable `.exe`, APK) carries the third-party notices of the software of other authors it includes: each component's license, where its source is, and the notices its license asks to keep. App Info opens them |

---

## 7. Success metrics (MVP)

- User creates vault, adds files, locks it, and unlocks it on another PC from the same data folder or an exported copy.
- After simulating crash (orphan plaintext folder), recovery closes vault without corrupting `store/`.
- A wrong unlock password does not change `store/`. Lock does not ask for the password.
- Opening an exported `{display_name}-sevenzip.7z` with external 7-Zip works with same password.

---

## 8. Risks and mitigations

| Risk | Mitigation |
|-------|-----------|
| `store/` differs from the last close | `content_hash` in `persistence.json` → said in the unlock window (RF-47–48) |
| User ejects HD with vault open | The vault locks at once, nothing more is written there, and a toast names it; it unlocks once the drive is back; the encrypted store keeps what was saved |
| Wrong password after reboot | Unlock goes through Argon2id; a wrong password does not write `store/` |
| Corruption on close | Flush `store/` only after the index seal succeeds; optional backup zip |
| Poorly implemented virtual unlocked folder | RF-49 + integration tests |
| `.7z` export RAM | RF-50 (in-process pack, or fail — no plaintext temp) |
| Swap leaks session | RF-51 (minimize; document limit) |
| External apps read an open folder | An encrypted vault with no unlocked folder keeps its files in Upriv (RF-52) |
| Copied text or passwords stay on the clipboard | Marked sensitive where the system allows; cleared on timer (per-vault `[clipboard]` or global `[passwords].clipboard_clear_seconds`), vault close, and desktop quit while still in place (RF-52b) |
| Plaintext traces after `plain_text` | Close overwrites the folder before removing it (RF-41–44); SSD/flash limits are documented |
| Two PCs on same USB | RF-54 lockfile + warning |
| External 7-Zip vs in-app export | Do not spawn `7zz`; pack with `sevenz-rust2` |
| Very large vault / insufficient RAM | UI documents limits (`warning.encrypted_ram`); split vaults; or **`plain_text`** |
| Android: OTG disconnected with vault open | Unclean close; the encrypted store keeps what was saved |
| Android: Intent doesn't open folder in some manager | Chooser + document tested apps |
| Android: storage scope | SAF mandatory |
| Accumulated backups | RF-56 UI; `keep_last` policy / delete old |

---

## 9. Suggested roadmap

How versions are numbered, and what `1.0.0` promises: [`docs/gitflow/README.md`](../../docs/gitflow/README.md#versioning).

### 0.1.0 — first release, through its betas

Desktop (Linux + Windows):
- **Storage modes (UI):** `encrypted` (default), `plain_text` — warnings per §1.6
- `encrypted` flow: `store/` → in-app file manager, then the virtual unlocked folder → close → flush `store/`
- `plain_text` flow: `store/` → plaintext unlocked folder → close → `store/` + wipe that folder
- Compression presets for `.7z` export (none/low/medium/high → RF-31b)
- `app_settings.toml` + defaults
- Basic recovery + `persistence.json` (RF-47–48)
- States `open` / `closed`
- Session keys in RAM; lock does not ask; no password file on disk
- Virtual mount + anti-plaintext tests (RF-49)
- Vault list UI + dark theme (RF-UI-01–10; §3.7)
- Backup zips in the data folder's `upriv-backups/<id>/` or a backup folder from the device's lists (`keep_last` / `keep_all`)
- Per-device folder lists for the data folder, the unlocked folders, and the backup folders, whose order decides which folder is used
- Settings UI

Android:
- React Native + `upriv-ffi` (UniFFI); single APK bundles UI, bridge, and `libupriv_ffi.so`
- Storage-access data folder: Documents/Upriv, or a picked folder (OTG HD included)
- In-app file manager; `plain_text` folder at the chosen place
- Open/close vault; OTG recovery
- Open a folder in the system Files app
- Documented Plan B (ZArchiver + exported `{display_name}-sevenzip.7z`)

### After 0.1.0 — a minor version each, in any order
- macOS
- iOS (App Store; no APK on HD)

### 1.0.0
- The vault format frozen, real use without data loss, and no serious bug open on the platforms offered. It does not wait for macOS or iOS
- Polish, documentation

### Later (not scheduled)
- **HD bundle installer**
- **Backups on another drive:** keep or copy the backup zips outside the vault's own drive, so a dead drive does not take the vault and its backups together.
- **Check vault:** read and verify every chunk of a vault on request, as a job with progress and Stop, and mark each file whose data is missing or damaged, so damage is found while a backup still holds a good copy.
- **Store format spec and recovery tool:** document the `store/` format, and ship a small standalone tool that reads a vault with its password, so the data stays readable without Upriv.

---

## 10. Product references (context)

- **Cryptomator:** mounted-folder vault UX; proprietary format; paid mobile.
- **7-Zip / ZArchiver:** `.7z` format; no lifecycle orchestration.
- **LUKS:** block/partition; not cross-platform on exFAT.
- **YukiCrypt:** single `.ykc` file; desktop; not 7z.

Upriv = **vault UX** + **an encrypted `store/` with an open protocol** + **portable `.zip` and `.7z` exports**.

---

## 11. Layers and glossary

### 11.1 Layers (official abstraction names)

| Layer (ID) | UI (i18n) | What | Path / runtime |
|-------------|---------|-------|----------------|
| **`store`** | — | Ciphertext at rest | `vaults/<id>/store/` |
| **`session`** | `layer.session` | Active logical view (mount + RAM) | virtual unlocked folder |
| **`plain`** | `layer.plain` | `plain_text` only: files in plaintext on disk while open | real unlocked folder from the vault's list |

Open: **`store` → `session`** (or **`plain`**). Close: flush back to **`store`**.

The storage mode (sealed in the index, copied to `[storage] mode` in TOML):

| Mode | Layers used |
|------|-------------|
| `encrypted` | `store` + `session` (default) |
| `plain_text` | `store` + `plain` |

Suggested Rust modules: `upriv_core::store`, `::session`, `::plain`.

### 11.2 Glossary

| Term | Definition |
|-------|-----------|
| Data folder | The folder that holds `.upriv`, with a standardized layout (not a vault itself). Upriv uses one at a time, "the data folder"; the plural names only several of them, such as the choices of the data folder list |
| **Data folder list** | The data folders each device may use, one device group per device, in `.upriv-data-folders.toml` in the app home. The UI says "the list of data folders"; code and docs say "the data folder list" (`DataFolderList`) |
| **`store`** | Ciphertext at rest — `vaults/<id>/store/` |
| **`session`** | Virtual mount + keys in RAM (`encrypted`) |
| **`plain`** | Plaintext unlocked folder on disk while `plain_text` is open |
| **Unlocked folder** | The folder on a device where an open vault's files appear to other apps: `{folder}/upriv-unlocked/{vault_id}` |
| **Workspace** | The in-app file manager's working area for one vault (open tabs, expanded folders, unsaved edits, view choices, where each audio or video file was), kept in `.upriv-workspace.json` |
| **Device group** | What one folder list keeps for one device: its system, its rows, and the order of its choices. The screen names the device by its system and the first 5 characters of its ID |
| Close vault | Flush session into `store/` → unmount → zeroize RAM |
| `open` | Active `session` (runtime) |
| `closed` | `store/` at rest |
| Export | Separate action: `.zip` of `store/` (Recommended), `.7z` (with no password: Insecure), or plain-text `.zip` (Insecure). The Insecure ones need durable recovery support |
| SAF | Storage Access Framework (Android) |
| Data folder tree | `content://` tree of the data folder's grant on Android |

---

*Document intended to align implementation (see SDD.md) and onboarding of other AIs or developers.*
