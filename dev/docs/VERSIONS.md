# Pinned toolchain — `dev/` (stability-first)

**Policy:** exact versions in `package.json` / `Cargo.toml`; refresh only after testing desktop (`npm run build`, `npm run electron:build`) and mobile (`npm run typecheck`, `expo start`). Product specs: `dev/docs/` (`prd.md`, `sdd.md`, `ARCHITECTURE.md`).

**Product version:** edit **`VERSION`** at the repository root only, then run `npm run sync-version --prefix dev` (or `build` / `electron:build`, which sync automatically). CI runs `scripts/check-version.mjs` via `./r l` to catch drift.

**Product versioning policy ([SemVer 2.0.0](https://semver.org/)):**
- Format: `MAJOR.MINOR.PATCH`, with dot-separated numeric pre-release identifiers before a release (e.g. `1.0.0-beta.1`, `1.0.0-beta.2`, `1.0.0-rc.1`, then `1.0.0`).
- Always put a dot before the pre-release number (`-beta.1`, `-beta.2`, `-beta.10` — never `-beta1`), so package managers and SemVer parsers compare the counter numerically (`beta.10 > beta.2`) instead of lexically.
- Precedence: `0.x.y-beta < 1.0.0-beta.1 < 1.0.0-beta.2 < 1.0.0-rc.1 < 1.0.0 < 1.1.0 < 2.0.0-beta.1 < 2.0.0`. Never tag a higher major pre-release (such as `2.0.0-beta`) ahead of `1.0.0`, because SemVer orders `2.0.0-beta > 1.0.0`.
- Beta stability: until `1.0.0` stable is released, the `.upriv/` on-disk layout and store format are not frozen and no legacy beta migration code is kept; users move across breaking beta changes via Export/Import (e.g. portable `.7z` or plain-text `.zip`).
- Android releases: keep `versionName` synced with `VERSION`, and always bump the integer `expo.android.versionCode` in `dev/apps/mobile/app.json` monotonically for every published APK (`expo prebuild` writes it into the generated `android/`).
- Release branches and Git tags: see [`docs/gitflow/README.md`](../../docs/gitflow/README.md#versioning).

**Last reviewed:** 2026-12-18 (Electron 45.8.2, electron-builder 26.18.0, `@electron/fuses` 1.8.0; Vite 6.4.6, `@vitejs/plugin-react` 4.7.0, PostCSS 8.5.34, `fflate` 0.8.3; every npm package pinned exact; the Linux packages built with zig and `cargo-zigbuild` on a glibc 2.28 floor.)

## System

| Tool | Version | Notes |
|------|---------|--------|
| Node.js | **26.15.1** (`.nvmrc`: `26.15.1`) | All project manifests pin `engines.node` to `.nvmrc`. CI checks the running version and rejects ranges in direct npm dependencies. |
| Rust | **1.94.0** (`rust-toolchain.toml`) | `rustup` installs this channel in `dev/` |
| `workspace.package.rust-version` | **1.94.0** (`Cargo.toml`) | MSRV field — keep aligned with toolchain |
| glibc floor (Linux packages) | **2.28** | Debian 10, Ubuntu 20.04, RHEL 8, and later. `npm run daemon:build:linux` (`scripts/build-linux-daemon.sh`, run by `electron:build`) links `upriv-daemon` and `libupriv_fuse.so` against it and stops when either needs a newer glibc; the `.deb` depends on `libc6 (>= 2.28)` |
| zig | **0.17.1** | Linux release build only: the linker of `cargo-zigbuild`. From ziglang.org, its minisign signature checked; the script refuses another version |
| `cargo-zigbuild` | **0.24.1** | Linux release build only: `cargo install --locked cargo-zigbuild@0.24.1`; the script refuses another version |
| `cargo-ndk` | **4.1.2** | Android FFI build only (`scripts/build-android-ffi.sh`, `libupriv_ffi.so` for each Android ABI): `cargo install --locked cargo-ndk@4.1.2` |

## Desktop — JavaScript (`dev/apps/desktop/` + `dev/apps/electron/`)

| Package | Version | Role |
|---------|---------|------|
| `react` / `react-dom` | **18.3.1** | UI (LTS ecosystem; avoids React 19 churn) |
| `vite` | **6.4.6** | Bundler (the Vite 6 line; see below) |
| `@vitejs/plugin-react` | **4.7.0** | React + Fast Refresh for Vite |
| `typescript` | **5.7.3** | Type-check |
| `tailwindcss` | **3.4.17** | Styling (v3 = long-term docs/tooling) |
| `postcss` | **8.5.34** | CSS pipeline |
| `fflate` | **0.8.3** | The zip of log files the Logs window downloads (`zipSync` only); the phone pins the same for its share |
| `autoprefixer` | **10.4.21** | CSS pipeline |
| `electron` | **45.8.2** | Desktop shell (Chromium 156, embedded Node 24.24.0) |
| `electron-builder` | **26.18.0** | AppImage / `.deb` / NSIS / DMG packaging; the AppImage toolset pinned to `0.0.0` (`build.toolsets.appimage`) |
| `@electron/fuses` | **1.8.0** | Flips Electron's fuses in `scripts/afterPack.cjs` (`RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, `EnableNodeCliInspectArguments` off) |

## Shared — JavaScript (`dev/apps/shared/`)

| Package | Version | Role |
|---------|---------|------|
| `pdfjs-dist` | **6.5.438** (exact) | The PDF viewer on desktop and the phone (`@upriv/shared/pdf-viewer`, its legacy build); its worker, CMaps, and standard fonts are served beside each page (`vite/pdfjsAssets.mjs`) |

## Desktop — Rust (`dev/crates/`)

| Crate | Version | Role |
|-------|---------|------|
| `upriv-core` | workspace | Product logic (**rlib** — linked into daemon / `upriv-ffi`, not shipped as its own `.so`) |
| `upriv-rpc` | workspace | Shared CORE RPC handlers (daemon + ffi) |
| `upriv-daemon` | workspace | stdio JSON-RPC sidecar for Electron (no TCP port) |
| `upriv-ffi` | workspace | UniFFI cdylib for mobile (`libupriv_ffi.so`) |
| `sevenz-rust2` | **0.27.0** (exact, `dev/vendor/`) | Portable `.7z` export/import in RAM, with `lzma-rust2` 0.26.0 (without `optimization`) and its own AES; the chain, and the patch that wipes its keys and passwords, are listed in `dev/vendor/MANIFEST.txt` |
| `zip` | **0.6.6** (exact) | Store zips, backups, plain-text `.zip`, Export data folder |
| `tempfile` | **3.27.0** (exact) | Tests only (dev-dependency) |

## Mobile — JavaScript (`dev/apps/mobile/`)

| Package | Version | Role |
|---------|---------|------|
| `expo` | **52.0.49** | SDK (mature line; last 52.x patch) |
| `react` | **18.3.1** | Same major as desktop |
| `react-test-renderer` / `@types/react-test-renderer` | **18.3.1** | Mobile component tests in Vitest |
| `react-native` | **0.76.9** | Default RN for Expo SDK 52 |
| `expo-dev-client` | **5.0.20** | Custom native module / `libupriv_ffi.so` (not Expo Go) |
| `upriv-core` (local Expo module) | `file:./modules/upriv-core` | UniFFI Kotlin → `invoke` / `appVersion` |
| `expo-status-bar` | **2.0.1** | Status bar API |
| `expo-keep-awake` | **14.0.3** | Keeps the phone awake while a job runs or a vault closes (`useKeepAwakeWhile`); the version Expo 52 ships |
| `react-native-safe-area-context` | **4.12.0** | Safe areas |
| `react-native-screens` | **4.4.0** | Native screen primitives |
| `typescript` | **5.7.3** | Same as desktop |
| `@types/react` | **18.3.18** | Types for React 18 |
| `babel-preset-expo` | **12.0.12** | Matches SDK 52 |
| `@babel/core` | **7.26.10** | Babel |
| `vite` | **6.4.6** | Builds the PDF viewer page into the Expo module's Android assets (`npm run build:pdf-viewer`); same pin as desktop |
| `androidx.webkit` (Gradle, `modules/upriv-core`) | **1.12.1** | The PDF viewer's WebView: assets on an https origin (`WebViewAssetLoader`) and a message channel only that origin reaches |
| `androidx.media3` `media3-exoplayer`, `media3-ui` (Gradle, `modules/upriv-core`) | **1.5.1** | The audio and video player (`UprivMediaView`): ExoPlayer and its `PlayerView` controls, built against compileSdk 35 as the module is. No session module, so nothing reaches the system's media controls |

**Expo config:** `newArchEnabled: true` in `app.json`; the `upriv-core` module's views (`UprivPdfView`, `UprivMediaView`) run on the New Architecture.

**Not used:** Expo SDK 53+ / RN 0.79 / React 19 on mobile (kept for a later coordinated upgrade with desktop).

## Future (not in scaffold)

| Stack | Suggested pin | When |
|-------|---------------|------|
| iOS UniFFI staticlib | same `upriv-ffi` | After Android path is proven |

## Why not “latest”?

| Choice | Rationale |
|--------|-----------|
| Electron **45.x** | Supported Extended Stable Chromium 156 line; exact pin for reproducible builds |
| React **18** not 19 | Broader library compatibility for a long-lived product |
| Vite **6**, not a later major | A Vite major is its own migration, tested on both builds (the desktop renderer and the phone's PDF viewer page); the 6.4 line still takes security fixes, and Vitest 3 runs on it |
| Tailwind **3** not 4 | Stable PostCSS workflow; v4 is a separate migration |
| Expo **52** + RN **0.76** | Matches React **18** desktop; SDK 53/RN 0.79 deferred |
