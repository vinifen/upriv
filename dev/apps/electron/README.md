# Upriv — Electron shell

Spawns `upriv-daemon`, exposes `window.upriv` via preload, packages AppImage / NSIS / DMG.

Canonical product rules: [`.agent/AGENT.md`](../../../.agent/AGENT.md).

## Scripts

```bash
cd dev/apps/electron
npm ci
npm run typecheck
npm run dev          # Vite :1420 + Electron (--dev)
npm run start        # production renderer path (after electron:build from dev/)
npm run dist         # electron-builder (run from dev/: npm run electron:build)
```

From `dev/`: `npm run electron:dev` / `npm run electron:build` (Linux `.deb` + AppImage).

Windows (on a Windows host): `npm run electron:build:win` → NSIS setup + portable `.exe`.  
Step-by-step (MSVC, icons, pitfalls): [`docs/WINDOWS-BUILD.md`](../../docs/WINDOWS-BUILD.md).

## Module system

| Package                         | `"type"`   | Why                                                                                |
| ------------------------------- | ---------- | ---------------------------------------------------------------------------------- |
| **electron** (`apps/electron/`) | `commonjs` | Electron main/preload compile with `tsc` to `dist/*.js` — Node `require` semantics |
| **desktop** (`apps/desktop/`)   | `module`   | Vite 6 ESM for the React renderer                                                  |

The renderer talks to main only through **`window.upriv`** (preload bridge), not direct Node APIs.

## Dev notes

- **`npm run preview`** (desktop) serves browser `dist/` only — not the Electron bundle. Use `electron:dev` or AppImage to test the shell. Plain Chrome on `localhost:1420` has no `window.upriv` — `isElectronRenderer()` is false.
- **Debug vs release daemon:** `npm run electron:dev` builds `target/debug/upriv-daemon`; `npm run electron:build` uses `target/release/upriv-daemon`, which its `daemon:build:linux` step links against glibc 2.28. UI version (repo-root `VERSION`) is the same; only the binary profile changes. `resolveDaemonBinary()` prefers debug when present in dev.
- **Dev run:** `npm run dev` builds main, then `scripts/dev.mjs` serves the window with the desktop app's Vite inside its own process and opens Electron on it once port 1420 answers. Closing Electron, or Ctrl+C, ends both. A port already taken stops the run with Vite's message. The first launch may briefly show a blank window while Vite prepares the packages; reload once if needed.
- **DevTools:** open automatically in `--dev` mode (detached). Skip them with `npm run dev -- --no-devtools`: what follows `--` goes to Electron.
- **Linux:** AppImage keeps Chromium's user-namespace sandbox when allowed by the kernel, falling back to `--no-sandbox` only when restricted (e.g. Ubuntu 23.10+ AppArmor); see `dev/README.md` troubleshooting.
- **Window and desktop entry (Linux):** `desktopName` in `package.json` (`upriv-electron.desktop`) is the name Electron gives its windows (the Wayland app_id and the X11 window class), and electron-builder writes the same name, without `.desktop`, as the desktop entry's `StartupWMClass`, so the dock links the running window to the entry.
- **A renderer that dies:** when the window's renderer process is gone for any reason but a clean exit, main loads the page again (`rendererReload.ts`), so the window comes back with the vault list from core and auto-close runs again; it does not while Upriv quits, nor when the page died within a minute of the last such reload, so a page that cannot start stays as it is.
- **Audio and video:** main registers the `upriv-media:` scheme before the app is ready (standard, secure, streaming; no `fetch()`, no CORS) and answers it from `mediaStream.ts`: `media_stream_open` gives an audio or video tab a token of 32 random bytes for one file of an open vault, and each request is answered by range from `vault_fs_read_range`, in RAM, with `Cache-Control: no-store`. A download of a stream never starts (`will-download`). A token goes on `media_stream_close`, when its vault's session opens or ends, when the data folder changes, when the page loads again, crashes, or closes, when the daemon exits, and on quit. The `--disable-features=HardwareMediaKeyHandling,MediaSessionService` switch keeps playback off the media keys and the system's media surfaces (MPRIS, the Windows media overlay). The window may ask for full screen, the one permission besides the sanitized clipboard write.
- **Third-party notices:** `npm run build:notices`, which each packaging script (`pack`, `dist`, `dist:linux`, `dist:win`) runs first, writes `target/notices/desktop/THIRD-PARTY-NOTICES.txt` from the window's last build, with its stamp (`target/notices/desktop.sha256`), and `extraResources` puts it in `resources/`. `afterPack` stops the build when the package holds no notices, or when the stamp no longer matches them or the lockfiles, package lists, and version they were written from. `open_third_party_notices` opens that file in a package, and outside one (`electron:dev`, `npm run start`) the one in `target/notices/desktop/`; when the file is missing, App Info says it could not open them.

## Linux `--no-sandbox`

Chromium’s OS SUID sandbox (`chrome-sandbox`) cannot run from an AppImage's `nosuid` mount, so AppImage relies on unprivileged user namespaces when available and falls back to `--no-sandbox` only when the kernel blocks them (e.g. Ubuntu 23.10+ AppArmor).

- **Dev only:** `npm run dev` / `npm start` pass `--no-sandbox` on the CLI. That is **not** the production policy.
- **Packaged Linux:** `afterPack` renames the Electron binary to `*.bin` and installs a bash wrapper for **all** linux-unpacked trees (AppImage and `.deb` share that tree). The wrapper probes unprivileged user namespaces at launch and adds `--no-sandbox` **only when `$APPIMAGE` names an existing file and user namespaces are unavailable**. Systems where unprivileged user namespaces work (Fedora, Arch, Debian 11+) run the AppImage with Chromium's user-namespace sandbox enabled; `.deb` keeps `chrome-sandbox` (spoofed `APPIMAGE=1` does not disable it). `afterAllArtifactBuild` wraps the finished `.AppImage` so opening it extracts and runs without system `libfuse2`, and sets `UPRIV_PORTABLE_FILE` so the data folder stays beside the download. The `.deb` omits `fuse3` from Depends and Recommends. Both Linux packages request installation only through **Install FUSE**.
- **macOS DMG:** experimental scaffold — **not notarized**; Gatekeeper will reject unsigned builds until signing is added. Packaged macOS always uses `installed` (Application Support), never portable-beside-`.app`.
- **Windows portable:** Electron uses `PORTABLE_EXECUTABLE_DIR` when set so data stays beside the stable `.exe`, not under `%TEMP%` extract.
- `--no-sandbox` stays out of `package.json`: `linux.executableArgs` would reach the `.deb` too, and `appImage.executableArgs` is `[]` because electron-builder's AppImage toolset otherwise writes `--no-sandbox` into the AppImage's desktop entry. electron-builder's `AppRun` makes the same check as the wrapper (`unshare -Ur true`) and passes `--no-sandbox` only when it fails.
- **Fuses:** `afterPack` flips Electron's fuses on its binary before the wrap (`@electron/fuses`): `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, and `EnableNodeCliInspectArguments` are off in every package, so `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and `--inspect` cannot run code in the packaged app. electron-builder's own `electronFuses` would run after the wrap, on the wrapper script, so it stays unset.
- **Renderer** `webPreferences.sandbox: true` stays on; note that when `--no-sandbox` is active, Chromium's OS-level renderer sandbox is disabled and `webPreferences.sandbox: true` keeps only Electron's sandboxed preload environment.

**Trade-off:** On systems that restrict unprivileged user namespaces (e.g. Ubuntu 23.10+ AppArmor), AppImage falls back to disabling Chromium's OS sandbox so the app can start; install the **`.deb`** on those systems for full OS sandboxing.

**Not used on Windows/macOS** packaged targets in the current `electron-builder` config, and `main.ts` has no cross-OS sandbox-disabling switch.

## RPC contract

Method name constants: **`@upriv/shared` `CORE_RPC_COMMANDS`** and **`SHELL_ONLY_RPC_COMMANDS`**. The renderer allowlist is their union (`ELECTRON_IPC_METHODS`). Execution gate: **`upriv-rpc`** via **`upriv-daemon`**. Electron main handles the shell-only methods (`app_exit`, file dialogs, reveal, terminal, `open_third_party_notices`, `winfsp_*`, `fuse_*`, `media_stream_*`) and sends `app_shutdown` itself when the daemon should exit.

Logs (daemon): `log_list` / `log_get` / `log_delete` are core methods and go to the daemon.

## Layout

```text
src/
├── main.ts           # BrowserWindow, IPC allowlist, prod menu + no reload key
├── preload.ts        # contextBridge → window.upriv
└── daemon.ts         # stdio NDJSON ↔ upriv-daemon (env whitelist)
build/icons/          # AppImage / installer icon
```
