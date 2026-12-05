# Pinned toolchain — `dev/` (stability-first)

**Policy:** exact versions in `package.json` / `Cargo.toml`; refresh only after testing desktop (`npm run build`, `npm run electron:build`) and mobile (`npm run typecheck`, `expo start`). Product specs: `dev/docs/` (`prd.md`, `sdd.md`, `ARCHITECTURE.md`).

**Product version:** edit **`VERSION`** at the repository root only, then run `npm run sync-version --prefix dev` (or `build` / `electron:build`, which sync automatically). CI runs `scripts/check-version.mjs` via `./r l` to catch drift.

**Last reviewed:** 2026-12-05 (the `.7z` chain vendored: `sevenz-rust2` 0.27.0; exact `zip` and `tempfile`.)

## System

| Tool | Version | Notes |
|------|---------|--------|
| Node.js | **22.13+** (`.nvmrc`: `22.23.5`) | Matches `engines` in `package.json`, `electron/package.json`, and `mobile/package.json`; `pdfjs-dist` asks for 22.13 |
| Rust | **1.94.0** (`rust-toolchain.toml`) | `rustup` installs this channel in `dev/` |
| `workspace.package.rust-version` | **1.94.0** (`Cargo.toml`) | MSRV field — keep aligned with toolchain |

## Desktop — JavaScript (`dev/apps/desktop/` + `dev/apps/electron/`)

| Package | Version | Role |
|---------|---------|------|
| `react` / `react-dom` | **18.3.1** | UI (LTS ecosystem; avoids React 19 churn) |
| `vite` | **6.3.5** | Bundler (mature line; not Vite 7) |
| `@vitejs/plugin-react` | **4.4.1** | React + Fast Refresh for Vite 6 |
| `typescript` | **5.7.3** | Type-check |
| `tailwindcss` | **3.4.17** | Styling (v3 = long-term docs/tooling) |
| `postcss` | **8.4.49** | CSS pipeline |
| `autoprefixer` | **10.4.21** | CSS pipeline |
| `electron` | **45.5.0** | Desktop shell (Chromium 156, Node 24) |
| `electron-builder` | **25.1.8** | AppImage / NSIS / DMG packaging |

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
| `react-native` | **0.76.9** | Default RN for Expo SDK 52 |
| `expo-dev-client` | **~5.0.20** | Custom native module / `libupriv_ffi.so` (not Expo Go) |
| `upriv-core` (local Expo module) | `file:./modules/upriv-core` | UniFFI Kotlin → `invoke` / `appVersion` |
| `expo-status-bar` | **2.0.1** | Status bar API |
| `expo-keep-awake` | **~14.0.3** | Keeps the phone awake while a job runs or a vault closes (`useKeepAwakeWhile`); the version Expo 52 ships |
| `react-native-safe-area-context` | **4.12.0** | Safe areas |
| `react-native-screens` | **4.4.0** | Native screen primitives |
| `typescript` | **5.7.3** | Same as desktop |
| `@types/react` | **18.3.18** | Types for React 18 |
| `babel-preset-expo` | **12.0.12** | Matches SDK 52 |
| `@babel/core` | **7.26.10** | Babel |
| `vite` | **6.3.5** | Builds the PDF viewer page into the Expo module's Android assets (`npm run build:pdf-viewer`); same pin as desktop |
| `androidx.webkit` (Gradle, `modules/upriv-core`) | **1.12.1** | The PDF viewer's WebView: assets on an https origin (`WebViewAssetLoader`) and a message channel only that origin reaches |

**Expo config:** `newArchEnabled: false` in `app.json` until `upriv-core` native module is tested on New Architecture.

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
| Vite **6** not 7 | `@vitejs/plugin-react` 4.x targets Vite 4–6; v6 drops Vite 7 |
| Tailwind **3** not 4 | Stable PostCSS workflow; v4 is a separate migration |
| Expo **52** + RN **0.76** | Matches React **18** desktop; SDK 53/RN 0.79 deferred |
| `newArchEnabled: false` | The `upriv-core` Expo module (UniFFI / JNA) is tested on the old architecture only |
