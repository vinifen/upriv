# Architecture — Upriv (cross-platform stack)

**Language:** English (UI copy: `dev/apps/shared/locales/` — see `LOCALE.md`)

**Product version:** `0.1.0`, the first release  
**Date:** 2026-05-31  
**Status:** Approved direction  
**Companion:** `prd.md`, `sdd.md`

> **Rest layout, storage modes, backups, and export:** [`.agent/SECURITY-CRYPTO.md`](../../.agent/SECURITY-CRYPTO.md). Rest = `store/`; lock = close (flush the session); portable `.7z` is packed **in RAM** (`sevenz-rust2`).

---

## 1. Summary

| Platform | UI | Shell | Core | Deliverable |
|----------|-----|-------|------|-------------|
| **Desktop** (Linux, Windows, macOS; x86_64 + ARM64) | React (web) + TypeScript | Electron + `upriv-daemon` | `upriv-core` (Rust) | Single executable per OS (`.exe`, AppImage, `.app`, …) |
| **Mobile** (Android; iOS later) | React Native + TypeScript | RN native runtime | `upriv-core` (Rust) | Single APK / IPA (Rust as `.so` / static lib inside the package) |

**One Rust core, two UI stacks.** Desktop and mobile share `upriv-core`, i18n keys, types, and business flows — not the same JSX/DOM markup.

---

## 2. Layer responsibilities

### 2.1 UI (React / React Native) — presentation only

The UI layer **must not** implement:

- Encryption or decryption
- Password derivation or key handling (beyond collecting input and passing it to Rust)
- Disk I/O on vault paths (read/write/delete)
- FUSE / mount / SAF file operations
- `.7z` packing or unpacking
- Session state persistence on disk

The UI **does**:

- Render screens (vault list, unlock, settings, backups, recovery)
- Collect user input (password, vault name, order)
- Call Rust (`invoke` on desktop, native module on mobile)
- Display errors, progress, and i18n strings
- Hold the password in JS memory **only while the unlock dialog is open**; pass to Rust immediately; never store in `localStorage`, files, or app settings

### 2.2 `upriv-core` (Rust) — all sensitive and I/O logic

Single crate, compiled per target triple:

| Concern | Owner |
|---------|--------|
| RAM session, `zeroize` passwords | `upriv-core` |
| Crypto (Argon2id + XChaCha20-Poly1305) | `upriv-core` |
| Disk / SAF via `host_fs` (Android trees under `/upriv-saf-root`) | `upriv-core` |
| In-process `.7z` pack/unpack in RAM (`sevenz-rust2`; fail if RAM is insufficient) | `upriv-core` |
| Vault state machine (`open` / `closed`) | `upriv-core` |
| Recovery, manifest, lockfile | `upriv-core` |
| FUSE mount (Linux desktop) | `upriv-core` + platform module |

Platform-specific code lives behind **`#[cfg(...)]`** or **`host_fs`** — not in separate “business logic” crates.

### 2.3 Bridge (UI ↔ Rust)

A **bridge** is generated or hand-written glue that lets the UI language call Rust:

| Platform | Bridge mechanism |
|----------|------------------|
| Desktop (Electron) | stdio JSON-RPC via `upriv-daemon` + `window.upriv.invoke()` preload |
| Mobile (React Native) | UniFFI → Expo module `UprivCore` → `libupriv_ffi.so` (Android) / staticlib (iOS); same `upriv-rpc` handlers as the daemon |

The bridge is **code inside the same package** (same `.exe` or same APK) — not a separate app or service.

### 2.4 Desktop security model (Electron)

| Layer | Control |
|-------|---------|
| Renderer | `contextIsolation`, `sandbox: true`, no `nodeIntegration`; `spellcheck: false`, and main gives the session no spellchecker language, so no text goes to a spellchecker and Chromium downloads no dictionary; the production build puts the CSP first in the page as a `<meta>` (`apps/desktop/vite.config.mjs`), since a `file://` page gets no response headers: `default-src 'self'`, no plugins, base, or form targets, `blob:` workers only for pdf.js's worker wrapper, and audio and video only from `upriv-media:`; a second `<meta>` beside it turns off DNS prefetch (`x-dns-prefetch-control`), so the hosts a Markdown preview or a PDF links to are not resolved before a click; the phone's PDF viewer page carries the same two |
| Preload | Exposes `window.upriv` (`invoke`, `onEvent`, `getPathForFile`, `classifyDroppedPath`, `statDroppedPaths`, `retrievePortalDrop`, `reportWork`, `quitNow`) — no raw `ipcRenderer` |
| Main process | Handles `SHELL_ONLY_RPC_COMMANDS` (`app_exit`, dialogs, reveal, terminal, WinFsp, FUSE, the third-party notices, the media streams); forwards the rest of the allowlist to the daemon; `upriv-rpc` rejects unknown methods. The open dialogs keep what they pick out of Windows' recent files (`dontAddToRecent`). The window gets no permission but the sanitized clipboard write and full screen. Audio and video play from `upriv-media:` (`mediaStream.ts`), which main answers by range from core in RAM for a token only the tab holds, with no cache and no download; media keys and the system's media surfaces are off. The window never leaves its page, and the isolated preload accepts trusted link activations and binds a single use to the selected URL. Vault links pass the workspace warning policy. Main validates the frame and URL before handing it to the browser or mail app and refuses new windows |
| Electron binary | Packaging flips its fuses (`scripts/afterPack.cjs`, `@electron/fuses`): `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, and `EnableNodeCliInspectArguments` are off, so `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and `--inspect` cannot run code in the packaged app |
| `upriv-daemon` | Child process; **stdio pipes only** (no TCP port); starts in its own folder; env whitelist (`PATH` with absolute entries outside the AppImage only, `HOME`, `LANG`, the host's `TMPDIR`, `XDG_*`, the display variables; no `LD_LIBRARY_PATH`); graceful `app_shutdown` before SIGTERM |
| Other children (Linux) | The portable AppImage extracts and runs in a private folder of its run, removed when Upriv quits. At startup Electron takes the empty and relative entries out of its own search lists (`PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`, `GSETTINGS_SCHEMA_DIR`). A terminal Upriv opens gets them without the AppImage's folders, with the host's `TMPDIR`, and without the AppImage and Electron variables or Upriv's own font list (`terminalEnv`). From the AppImage, Open folder and links start the system's `xdg-open` with that same environment, and Show in folder asks the file manager on the session bus (`org.freedesktop.FileManager1.ShowItems` through the system's `gdbus`), which the bus starts in its own environment, or opens the file's folder when none answers (`systemOpener`); outside the AppImage they go through Electron's `shell`. `gdbus` and `xdg-open` run from the system's folders only |
| Other children (Windows) | Electron starts PowerShell, reg, cmd, and Windows Terminal by full paths (`%SystemRoot%\System32`, Windows Terminal's app alias in `%LOCALAPPDATA%\Microsoft\WindowsApps`), never by name, so a file in the launch folder or the vault's folder never runs in their place. Windows Terminal starts in System32 and gets the folder through `-d`, because Windows looks in a program's starting folder for the programs it starts by name; a folder whose path holds `;`, which Windows Terminal reads as the start of another command, opens in cmd. The daemon loads the WinFsp DLL by its full path (`bin\` of WinFsp's `InstallDir`, the folder Electron checks before it offers the installer) and loads any other DLL only from its own folder and System32 (`SetDefaultDllDirectories`). It links the C runtime statically |
| Linux shell | `.deb` keeps `chrome-sandbox`; AppImage keeps Chromium's user-namespace sandbox when the kernel allows it and falls back to `--no-sandbox` only when restricted (e.g. Ubuntu 23.10+ AppArmor). Under `--no-sandbox`, Chromium's OS renderer sandbox is off and `webPreferences.sandbox: true` keeps only the sandboxed preload. The launcher wrapper (`scripts/afterPack.cjs`) sets the core file limit to 0 before it starts Electron, so a crash of Electron or the daemon leaves no core file |

Vault crypto and disk I/O never run in the renderer. Passwords pass from the renderer through main and the daemon to `upriv-core`, in RAM only.

#### Desktop bridge glossary

| Name | Layer | Meaning |
|------|-------|---------|
| `window.upriv.invoke()` | Preload → renderer | Raw IPC entry exposed by `contextBridge` |
| `desktopInvokeRaw()` | React (`lib/invoke.ts`) | IPC wrapper with timeout; throws `RpcError` |
| `rpcAppVersion()` / `rpcPickDirectory()` | React (`lib/rpc.ts`) | Per-method helpers with response validation |
| `CORE_RPC_COMMANDS` | `@upriv/shared` | Rust ops the desktop renderer and mobile both call |
| `MOBILE_ONLY_RPC_COMMANDS` | `@upriv/shared` | Rust ops only mobile calls (storage-access settings parse, import ingest) |
| `SHELL_ONLY_RPC_COMMANDS` | `@upriv/shared` | Electron main only (`app_exit`, dialogs, reveal, terminal, WinFsp, FUSE, the third-party notices) |
| `app_shutdown` | Electron main → daemon | Close open vaults before the daemon exits. `now` runs Close now on each one. Absent from the renderer allowlist |
| `RpcErrorBody` / `RpcError` | `@upriv/shared` (`core-rpc/errors.ts`) | Wire envelope + protocol codes |
| `VAULT_ERROR_CODES` | `@upriv/shared` (`vault/errors/codes.ts`) | upriv-core domain wire codes (`snake_case`) |
| `VAULT_ERROR_I18N_KEYS` / `vaultErrorI18nKey()` | `@upriv/shared` (`vault/errors/messages.ts`) | User UI: vault wire code → i18n |
| `errorDisplayI18nKey()` | `@upriv/shared` (`domain/errors/`) | Shared UI mapper (pipeline + vault wire codes only) |
| `desktopErrorI18nKey()` / `useErrorToast().showError` | Desktop (`lib/errorMessages.ts`, `hooks/useErrorToast.ts`) | Desktop UI mapper (+ bridge i18n) |
| `VaultPipelineError` | `@upriv/shared` (`vault-lifecycle/errors/codes.ts`) | Client pipeline wire codes |
| `lib/errors.ts` | Desktop | `BRIDGE_ERROR_CODES` only (not a merged product catalog) |

#### Error catalog rules

**Two layers — do not mix:**

| Layer | Language | Where | Shown to user? |
|-------|----------|-------|----------------|
| **Below client** (upriv-core, upriv-rpc, bridge) | English `message` + machine `code` | Rust, `upriv-rpc`, `invoke.ts` throws | No — logs and dev only |
| **Client UI** | i18n keys → `locales/*.json` | domain `errorMessages.ts` or `vault/errors/messages.ts` | Yes — toasts, modals, forms |

User-facing surfaces **must** use `useErrorToast().showError` / `desktopErrorI18nKey()` (desktop) or `errorDisplayI18nKey()` (shared/mobile) / domain `*ErrorI18nKey()` — **never** raw `error.message`.

Errors are **not** centralized. Each origin owns its map:

| Origin | Wire codes | i18n map |
|--------|------------|----------|
| upriv-core / daemon | `vault/errors/codes.ts` | `vault/errors/messages.ts` |
| Desktop bridge | `desktop/lib/errors.ts` | `desktop/lib/errorMessages.ts` |
| Form validation | `vault-create/validate.ts` | `vault-create/errorMessages.ts` |
| Lifecycle pipeline (client) | `vault-lifecycle/errors/codes.ts` | `vault-lifecycle/errors/messages.ts` |
| File rename (client) | `file-tree/fileNameValidation.ts` | `file-tree/errorMessages.ts` |
| RPC protocol (`unknown_method`, …) | `core-rpc/errors.ts` | none — log English only |

**Timeouts:** `CORE_RPC_TIMEOUT_MS` (`@upriv/shared`) holds the limit of every core method, `OPERATION_LIMIT_MS` (10 min) unless it names another; desktop `METHOD_TIMEOUT_MS` adds the shell-only ones. Work the person can stop and every close have none (`NO_DEADLINE_MS`): a job ends by itself or by Stop. See SDD §8.2.2.

**Lanes:** `lane_of` (`upriv-rpc` `lanes.rs`) says on which lane each method runs, for the daemon and for the phone (`CoreLanes` in Kotlin, held to the same table by a test). Only `Control` (job progress and stops, `app_version`, `data_folder_give_up`) answers on the thread that reads the requests, and it touches no disk, so a drive that hangs never holds a stop, a quit with no vault open, or the way to another data folder. See SDD §3.5.3.

**When adding a user-visible Rust error:** `upriv-core` + `VAULT_ERROR_CODES` + `VAULT_ERROR_I18N_KEYS` + `locales/*.json`.

**When adding a client-only user error:** `<domain>/errorMessages.ts` or `<domain>/errors/` when wire + i18n (2+ files) — do not add to `VAULT_ERROR_CODES`.

Bridge/protocol `RpcError`s are mapped in `desktopErrorI18nKey()` (`BRIDGE_ERROR_CODES`), not `errorDisplayI18nKey()`.

**Agent mindset:** these controls prioritize **boundaries, stability, and dev predictability** over “server-style” threat models — see [`.agent/AGENT.md`](../../.agent/AGENT.md) § Desktop shell hardening.

---

## 3. Packaging model

### 3.1 Desktop

One **native executable** per OS/architecture. Bundled inside or beside it:

- Chromium shell (Electron)
- Compiled frontend assets (`renderer-out/` → bundled as `renderer/`)
- `upriv-daemon` sidecar + `upriv-core`
- Portable `.7z` via `sevenz-rust2` inside `upriv-core` (no bundled `7zz`). Close flushes `store/`
- Third-party notices (`THIRD-PARTY-NOTICES.txt` in `resources/`): the license, source, and notices of each component of other authors the package carries, written by `scripts/third-party-notices.mjs desktop` from what the build includes. App Info opens it

**Packages** (`dev/target/release/bundle/electron/`):

- Linux: `Upriv-<version>-linux-<arch>.AppImage` (portable), `Upriv-<version>-linux-<arch>.deb` (installed)
- Windows: `Upriv-<version>-portable-x64.exe` (portable), `Upriv-<version>-setup-x64.exe` (installed)

Portable means one file, no install, and the data folder beside that file (PRD §3.5.1).

Build commands: see `dev/README.md` and `dev/apps/desktop/README.md`.

### 3.2 Mobile (Android)

**One APK** contains everything:

- React Native (JS bundle + native views)
- Bridge (Expo module + UniFFI)
- `libupriv_ffi.so` (arm64-v8a / armeabi-v7a / x86_64) — links `upriv-rpc` + `upriv-core` as rlibs
- Portable `.7z` via `sevenz-rust2` inside `libupriv_ffi.so` (no bundled `7zz`)
- Third-party notices (`third-party-notices.txt` in the `upriv-core` module's assets), written by `scripts/third-party-notices.mjs android`. App Info opens it

There is **no standalone `.exe` on Android** — the user installs one app icon; Rust is a native library inside the APK.

Distribution: an APK, installed once from a copy on the HD or any other source (PRD §3.6).

---

## 4. Repository layout

Development workspace (`dev/`):

```text
dev/
├── apps/
│   ├── desktop/              # React web UI (Vite)
│   ├── electron/             # Electron main/preload + electron-builder
│   ├── mobile/               # Expo / React Native + UniFFI Expo module
│   └── shared/               # @upriv/shared — TS domain types + service interfaces (no React)
├── crates/
│   ├── upriv-core/           # Shared Rust core (rlib)
│   ├── upriv-rpc/            # Shared CORE RPC handlers (daemon + FFI)
│   ├── upriv-daemon/         # Desktop stdio NDJSON sidecar → upriv-rpc
│   └── upriv-ffi/            # Mobile UniFFI (`libupriv_ffi.so` / staticlib)
├── docs/
│   ├── prd.md
│   ├── sdd.md
│   ├── ARCHITECTURE.md
│   └── i18n/
├── Cargo.toml                # Rust workspace
└── package.json              # dev scripts only (no root node_modules)
```

**Note:** Run `npm run electron:dev` from `dev/` (see `dev/apps/desktop/README.md`).

### 4.1 Module layout (folders & barrels)

Same rules across `@upriv/shared` domains, desktop features, and similar modules.

**Subfolders** — add `<module>/<concern>/` only when:

- **2+ files** share one concern, or
- a **semantic boundary** that will grow (not a single file “for organization”)

Otherwise keep files at the module root.

| Layer | Flat (typical) | Subfolder (when warranted) |
|-------|----------------|----------------------------|
| `@upriv/shared` domain | `file-tree/errorMessages.ts`, `vault-create/errorMessages.ts` | `vault/errors/`, `vault-lifecycle/errors/` (codes + messages) |
| Desktop features | `create/errorMessages.ts` | `file-manager/`, `lifecycle/hooks/` |
| Top-level domain module | `core-rpc/errors.ts`, `format/bytes.ts` | `domain/errors/` (cross-cutting module) |

**Barrels (`index.ts`)** — one per domain or feature folder; export **only symbols used outside** that module. No nested barrels in subfolders — internal code imports concrete paths (e.g. `vault/errors/messages.ts`). Desktop feature boundaries: `dev/apps/desktop/README.md` § Module boundaries.

**Domain test helpers — `*.shared.ts`:** name a file `*.shared.ts` under `<module>/tests/` when its exports are imported by **another** domain’s tests (and optionally also by this module). Example: `vault/tests/fixtures.shared.ts` → `vaultRowFixture` used by `vault-list`. Do **not** put same-module-only helpers in `*.shared.ts` (use `fixtures.ts`). Do **not** re-export test helpers from the domain production barrel (`vault/index.ts`). No `tests/index.ts`.

---

## 5. Code sharing (React web ↔ React Native)

| Shared (`shared/`) | Platform-specific |
|-----------------------------|-------------------|
| TypeScript types (`VaultRow`, settings DTOs) | Markup: `<div>` vs `<View>` |
| i18n keys and loaders | Styling: Tailwind vs StyleSheet |
| State hooks and flow logic | Modals, navigation, gestures |
| API function signatures (call into Rust) | `desktopInvoke` vs RN native module |

**Same component tree concept** (App → VaultList → VaultRow → modals), **different implementations** per platform: `apps/desktop` renders DOM, `apps/mobile` renders React Native, and both take types, hooks, and services from `@upriv/shared`.

Do **not** expect to copy `dev/apps/desktop/src/App.tsx` verbatim into React Native.

---

## 6. Storage access (`host_fs`)

Desktop and mobile share the same vault logic. `upriv-core` reaches disk through `host_fs`: desktop paths use `std::fs`; an Android storage-access tree is addressed as `/upriv-saf-root` (the data folder in use) or `/upriv-saf-tree/<key>` (every other picked tree: a list row, an export's folder), and `host_fs` sends those paths to the Kotlin `SafFs` bridge — URIs, never `/storage/…` paths.

See SDD §9.4 for Android SAF flow.

The system clipboard is reached the same way, through one bridge the host sets in `upriv-core` `clipboard` (`ClipboardBridge`): `upriv-daemon` sets its own on Windows (`clipboard-win`) and Linux (`arboard`, on X11 or through Wayland's data-control, with the `DISPLAY`, `XAUTHORITY`, `WAYLAND_DISPLAY`, and `XDG_RUNTIME_DIR` Electron passes to the daemon), and the Android module sets the Kotlin `SensitiveClipboard` through UniFFI `set_clipboard`. Both file manager copies (`vault_fs_clipboard_write`) and copied passwords (`clipboard_write_sensitive`) write through this bridge with the system's sensitive mark and keep only a `ClipMark` (never the copied text) in core's process tracker. Vault copies clear on the vault's `[clipboard]` timer (enabled by default, 2 minutes) and on session end; password copies always clear after `[passwords].clipboard_clear_seconds` (10–600 s, default 120 s) and on desktop quit (`app_shutdown`). `clipboard_check_expired` runs on desktop wake (`powerMonitor` resume) and Android foreground return (`AppState` active) to clear copies whose timer elapsed during sleep or Android backgrounding. macOS has no bridge yet, so the app copies there plainly (SDD §8.2). Random passwords are generated in `upriv-core` (`password_generate`, OS CSPRNG).

---

## 7. Recorded decisions (ADR)

| ID | Decision | Choice | Reason |
|----|----------|--------|--------|
| ADR-01 | Desktop UI | React web + Electron | Stable Chromium on Linux/Win/Mac; AppImage validated (2026-07-03) |
| ADR-02 | Mobile UI | React Native + TypeScript | Close to React mental model; max reuse of TS structure with desktop; one APK with Rust inside |
| ADR-03 | Mobile UI (rejected) | Flutter | React Native shares the TypeScript structure with desktop |
| ADR-04 | Mobile shell (rejected) | Tauri Android | Experimental; not acceptable for production vault app |
| ADR-05 | Desktop UI (rejected) | React Native desktop for Linux | No official stable RN for Linux; Electron is the desktop path |
| ADR-06 | Core | Single `upriv-core` crate | One implementation of crypto, 7z, states; compile to `.so`/`.dll`/linked exe per target |
| ADR-07 | Security boundary | UI = presentation; Rust = secrets + I/O | Minimize attack surface in JS; passwords never persisted in UI layer |
| ADR-08 | Android packaging | Single APK | RN + UniFFI bridge + `libupriv_ffi.so` (`sevenz-rust2` for export `.7z`) in one installable package |
| ADR-09 | Desktop packaging | Single executable per OS/arch | Electron + `upriv-daemon`; `.7z` export is in-process in `upriv-core` |
| ADR-10 | RN on Windows/macOS desktop | Not planned | Desktop stays React web + Electron; avoids duplicate desktop stacks |

---

## 8. Platform matrix

| OS | Release | UI | Unlocked folder | Status |
|----|-------|-----|-------------------|--------|
| Linux x86_64 / ARM64 | `0.1.0` | Electron + React | FUSE → encrypted store | Beta (x86_64 packages) |
| Windows x86_64 / ARM64 | `0.1.0` | Electron + React | WinFsp.Disk on the vault folder | Beta (x86_64 packages) |
| Android | `0.1.0` | React Native | SAF; plain-text vaults only, in picked trees (OTG HD, SD card) | Beta |
| macOS | Later | Electron + React | Platform mount | Planned |
| iOS | Later | React Native | Document picker + SAF-like APIs | Planned |

PDF tabs use pdf.js everywhere, through one viewer core (`@upriv/shared/pdf-viewer`): in the Electron renderer, loaded the first time a PDF shows, and on Android in a WebView view of `modules/upriv-core` (`UprivPdfView`) whose page Kotlin feeds by range from core.

Audio and video tabs use each platform's player: Chromium's in the Electron renderer, fed by range from core through Electron main (`upriv-media:`), and Media3 (`androidx.media3`) on Android in a native view of `modules/upriv-core` (`UprivMediaView`), whose data source Kotlin feeds by range from core. Image tabs share their zoom rules (`imageZoom.ts` in `@upriv/shared`).

---

## 9. Build status

See SDD §14.

---

## 10. References

- [Electron](https://www.electronjs.org/)
- [React Native](https://reactnative.dev/)
- [uniffi](https://mozilla.github.io/uniffi-rs/) (RN ↔ Rust bridge)
- PRD §3.5–3.6, SDD §4, §8, §9

---

*This document is the source for stack choice. Rest layout, modes, backups, and export: SECURITY-CRYPTO. Product requirements: PRD §3.6 (SAF, APK, picked folders on HD).*
