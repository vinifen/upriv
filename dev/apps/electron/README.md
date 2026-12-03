# Upriv — Electron shell

Spawns `upriv-daemon`, exposes `window.upriv` via preload, packages AppImage / NSIS / DMG.

Canonical product rules: [`.agent/AGENT.md`](../../../.agent/AGENT.md).

## Scripts

```bash
cd dev/apps/electron
npm install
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
- **Debug vs release daemon:** `npm run electron:dev` builds `target/debug/upriv-daemon`; `npm run electron:build` uses `target/release/upriv-daemon`. UI version (repo-root `VERSION`) is the same; only the binary profile changes. `resolveDaemonBinary()` prefers debug when present in dev.
- **Vite wait:** dev script uses `wait-on -t 30000` on port 1420; first launch may briefly show a blank window until HMR finishes — reload once if needed.
- **DevTools:** open automatically in `--dev` mode (detached). Skip with `--no-devtools` on the electron command.
- **Linux:** AppImage keeps Chromium's user-namespace sandbox when allowed by the kernel, falling back to `--no-sandbox` only when restricted (e.g. Ubuntu 23.10+ AppArmor); see `dev/README.md` troubleshooting.

## Linux `--no-sandbox`

Chromium’s OS SUID sandbox (`chrome-sandbox`) cannot run from an AppImage's `nosuid` mount, so AppImage relies on unprivileged user namespaces when available and falls back to `--no-sandbox` only when the kernel blocks them (e.g. Ubuntu 23.10+ AppArmor).

- **Dev only:** `npm run dev` / `npm start` pass `--no-sandbox` on the CLI. That is **not** the production policy.
- **Packaged Linux:** `afterPack` renames the Electron binary to `*.bin` and installs a bash wrapper for **all** linux-unpacked trees (AppImage and `.deb` share that tree). The wrapper probes unprivileged user namespaces at launch and adds `--no-sandbox` **only when `$APPIMAGE` names an existing file and user namespaces are unavailable**. Systems where unprivileged user namespaces work (Fedora, Arch, Debian 11+) run the AppImage with Chromium's user-namespace sandbox enabled; `.deb` keeps `chrome-sandbox` (spoofed `APPIMAGE=1` does not disable it). `afterAllArtifactBuild` wraps the finished `.AppImage` so opening it extracts and runs without system `libfuse2`, and sets `UPRIV_PORTABLE_FILE` so the data folder stays beside the download. The `.deb` does not depend on `fuse3`.
- **macOS DMG:** experimental scaffold — **not notarized**; Gatekeeper will reject unsigned builds until signing is added. Packaged macOS always uses `installed` (Application Support), never portable-beside-`.app`.
- **Windows portable:** Electron uses `PORTABLE_EXECUTABLE_DIR` when set so data stays beside the stable `.exe`, not under `%TEMP%` extract.
- Do **not** put `executableArgs: ["--no-sandbox"]` in `package.json` — that forced no-sandbox onto `.deb` as well.
- **Renderer** `webPreferences.sandbox: true` stays on; note that when `--no-sandbox` is active, Chromium's OS-level renderer sandbox is disabled and `webPreferences.sandbox: true` keeps only Electron's sandboxed preload environment.

**Trade-off:** On systems that restrict unprivileged user namespaces (e.g. Ubuntu 23.10+ AppArmor), AppImage falls back to disabling Chromium's OS sandbox so the app can start; install the **`.deb`** on those systems for full OS sandboxing.

**Not used on Windows/macOS** packaged targets in the current `electron-builder` config, and `main.ts` has no cross-OS sandbox-disabling switch.

## RPC contract

Method name constants: **`@upriv/shared` `CORE_RPC_COMMANDS`** and **`SHELL_ONLY_RPC_COMMANDS`**. The renderer allowlist is their union (`ELECTRON_IPC_METHODS`). Execution gate: **`upriv-rpc`** via **`upriv-daemon`**. Electron main handles the shell-only methods (`app_exit`, file dialogs, reveal, terminal, `winfsp_*`, `fuse_*`) and sends `app_shutdown` itself when the daemon should exit.

Logs (daemon): `log_list` / `log_get` / `log_delete` are core methods and go to the daemon.

## Layout

```text
src/
├── main.ts           # BrowserWindow, IPC allowlist, CSP (prod), prod menu + no reload
├── preload.ts        # contextBridge → window.upriv
└── daemon.ts         # stdio NDJSON ↔ upriv-daemon (env whitelist)
build/icons/          # AppImage / installer icon
```
