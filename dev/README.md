# Upriv — development workspace

> **New here?** Start at the [repo root README](../README.md) for a product overview and copy-paste run/build tutorials. This file is the deeper workspace / packaging reference.

Stable, pinned scaffold for desktop and mobile apps. **Desktop** = Electron shell + React UI + **`upriv-daemon`**; **mobile** = Expo + React Native (mocks in Expo Go; `upriv-ffi` in a native / release build). Core Rust logic lives in `crates/upriv-core`.

## Layout

```text
dev/
├── apps/
│   ├── desktop/        # React 18 + Vite 6 + TypeScript + Tailwind 3
│   ├── electron/       # Electron main/preload + electron-builder
│   ├── mobile/         # Expo SDK 52 + React Native 0.76 (mocks in Expo Go; native FFI in a dev client)
│   └── shared/         # @upriv/shared — domain types, service interfaces, and `./react` hooks (apps supply React)
├── crates/
│   ├── upriv-core/     # Shared Rust API (all platforms)
│   ├── upriv-fuse-abi/ # C callbacks for the Linux mount helper
│   ├── upriv-fuse/     # libupriv_fuse.so, loaded when a folder is opened
│   ├── upriv-rpc/      # Shared CORE RPC handlers (daemon + ffi)
│   ├── upriv-daemon/   # Desktop stdio NDJSON sidecar → upriv-rpc
│   └── upriv-ffi/      # UniFFI cdylib for mobile (libupriv_ffi.so)
├── js-lint/            # ESLint + Prettier only (shared/desktop/electron/mobile). Rust: cargo fmt/clippy.
├── docs/               # PRD, SDD, ARCHITECTURE, VERSIONS, LOCALE
├── Cargo.toml          # Rust workspace
├── .nvmrc              # Node 26.15.1 (see docs/VERSIONS.md)
└── rust-toolchain.toml
```

## Prerequisites

1. **Node.js 26.15.1** — `nvm use` in this folder (see `.nvmrc`)
2. **Rust 1.94.0** — `cd dev` (rustup reads `rust-toolchain.toml`) or `rustup toolchain install 1.94.0`
3. **Linux vault mount (optional):** the mount helper (`upriv-fuse`) builds and runs with no FUSE library: it mounts through `fusermount3` and `/dev/fuse`. The app and `upriv-daemon` start without `fuse3`. When FUSE is missing, selecting On enables the **Install FUSE** button. Only pressing that button requests installation of the distro `fuse3` package. The selected option confirms when the driver is ready or explains what to check if it remains unavailable. Save waits for installation or a different choice. An encrypted vault that opens with its folder enabled offers the same installer if the driver is missing. The in-app file manager works either way. **Windows unlocked folder while developing:** install [WinFsp](https://winfsp.dev/) once on this PC, or turn unlocked folders on after `apps/electron/scripts/fetch-winfsp.cjs` has the MSI. The Windows setup and the portable app carry that installer and ask at those same moments. Without the driver the app still runs and the in-app file manager is the folder. WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos — https://github.com/winfsp/winfsp

## Node dependencies

**No install at `dev/` root** — there is no root `node_modules`. Install lint once, then each app; `npm ci` installs exactly what each lockfile pins:

```bash
cd dev
npm ci --prefix js-lint                    # ESLint + Prettier (shared/desktop/mobile)
npm ci --prefix apps/shared
npm ci --prefix apps/desktop
npm ci --prefix apps/electron
npm ci --prefix apps/mobile
```

`./r l` needs `js-lint/node_modules` plus each app’s `node_modules` (React ESLint plugins live in desktop/mobile/shared; `tsc`/vitest use the app installs). Electron runs ESLint + Prettier as well. Rust fmt/clippy do not live in `js-lint/`.

`./r l` also runs clippy for Windows, Android, and macOS, so code behind those `cfg`s is linted on a Linux machine. It skips a target rustup does not have; CI installs all three. To run them locally:

```bash
rustup target add x86_64-pc-windows-gnu aarch64-linux-android aarch64-apple-darwin
```

## Commands

```bash
cd dev
./r h                 # list all commands
./r l                 # version + rustfmt/clippy (host + Windows/Android/macOS) + tsc/eslint/prettier
./r f                 # rustfmt/clippy --fix + prettier --write + eslint --fix + tsc
./r t                 # cargo test --workspace + shared/desktop/electron/mobile vitest
./r c                 # lint + test
./r d                 # wipe Vite cache, then Electron + upriv-daemon
./r m                 # wipe Metro/Expo cache, then expo start --clear
./r m -a              # same, then open Android
# Full names work too: ./r desktop, ./r lint, ./r check, ./r mobile -a
# Windows: ./r uses r.ps1 in PowerShell and r.cmd in cmd. The commands live in scripts/run.mjs.

# Same via npm:
npm run lint
npm run lint:fix
npm run test
npm run check
npm run desktop
npm run mobile

cargo test -p upriv-core   # Rust core only
cargo test -p upriv-core --lib -- --ignored on_linux_fuse   # The tests that mount a vault's folder (Linux, needs fuse3, and `cargo build -p upriv-fuse` first)
npm run rust:lint          # Rust only: rustfmt --check + clippy
npm run rust:fix           # Rust only: apply rustfmt + clippy --fix

# Vite renderer only (no daemon — use electron:dev for the app)
npm run dev

# Desktop / mobile without cache wipe:
npm run electron:dev
npm run mobile:start
npm run mobile:android

# Release build — Linux `.deb` (install) + `.AppImage` (portable)
# Needs zig + cargo-zigbuild (docs/VERSIONS.md): the daemon links against glibc 2.28
npm run electron:build
# Same: npm run electron:build:linux

# Windows — run on a Windows host (needs `upriv-daemon.exe` + electron-builder --win)
# Produces NSIS setup + portable .exe under target/release/bundle/electron/
npm run electron:build:win
```

On Ubuntu, prefer the **`.deb`** for “download and open” (Software Install / double-click). The `.deb` leaves `fuse3` out of both dependencies and recommendations. Both Linux packages request it only when the person presses **Install FUSE**. The AppImage is the portable file: it starts without system `libfuse2`, and the data folder stays beside that file.

## Versions

See **`docs/VERSIONS.md`**. Every `package.json` pins exact versions, with no `^` or `~` range.

## Product documentation

Architecture and requirements: **`docs/`** (`ARCHITECTURE.md`, `prd.md`, `sdd.md`).

## Packaging / distribution matrix

Where vault data lives (`UPRIV_DISTRIBUTION`) — **portable is only a desktop packaging mode**:

| Platform    | Installed                                                                    | Portable (data in the Upriv folder beside the app, or a `.upriv` beside it) | Build host                                  |
| ----------- | ---------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| **Linux**   | `.deb` → `~/.local/share/upriv`                                              | `.AppImage` (writable folder)                    | This Linux machine, with zig + `cargo-zigbuild`; both run on glibc 2.28+ |
| **Windows** | NSIS setup → `%LOCALAPPDATA%\Upriv`                                          | portable `.exe` (uses `PORTABLE_EXECUTABLE_DIR`) | Windows PC / Windows VM / CI                |
| **macOS**   | DMG → Application Support (`installed` always; never portable-beside-`.app`) | **No**                                           | Mac only (experimental / unsigned scaffold) |
| **Android** | Storage-access grant, Documents/Upriv by default                             | **No** — no “USB beside APK” model; not Electron | Android SDK + NDK (`npm run build:ffi` in `apps/mobile`) |

Adding folders to the data folder list (gear menu → Data folder) works with either packaging; it is not the same as portable packaging. The list is per device, so a portable copy on a USB drive opens the folder beside it on a machine it has not seen.

## Linux packaging

| Artifact        | Best for                | Notes                                                                                                                                                                        |
| --------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`.deb`**      | Ubuntu / Debian install | Double-click → Software Install. FUSE installation is optional and starts from **Install FUSE**. Upriv icons in hicolor (16–512) + menu entry. Data folder defaults to `~/.local/share/upriv` (install dir `/opt` is not writable). Keeps Chromium's sandbox (`chrome-sandbox`) everywhere. |
| **`.AppImage`** | Portable / no install   | Starts without system `libfuse2`. Data stays beside the downloaded file, in its Upriv folder (or a `.upriv` already beside it). Each run extracts and starts in a folder only this user can enter (`$TMPDIR/upriv-run.*`), removed when Upriv quits. The OS folder still asks for `fuse3` when that folder is turned on. Keeps Chromium's sandbox where the kernel lets a user make user namespaces; on Ubuntu 23.10 and later (24.04 LTS included), whose AppArmor blocks them, it runs without Chromium's sandbox, so install the `.deb` there. |

Build: `npm run electron:build` (or `electron:build:linux`).

Both start under a `TMPDIR` of any length: Chromium's single-instance socket goes in `/tmp` when that path is too long for one (`instanceLock.ts`). Both carry one font, Liberation Sans, used only on a system with none installed (`systemFonts.ts`, `build/linux/fonts.conf`), where Chromium would end the app at the first character its web fonts do not have; a character no font has shows as a box.

Both packages run on glibc 2.28 and newer (Debian 10, Ubuntu 20.04, RHEL 8, and later). `npm run daemon:build:linux`, the step of `electron:build` that builds `upriv-daemon` and `libupriv_fuse.so`, links them against glibc 2.28 with zig through `cargo-zigbuild` (versions in `docs/VERSIONS.md`) and stops when either needs a newer glibc. A plain `cargo build` needs the glibc of the machine that built it. The `.deb` depends on `libc6 (>= 2.28)`. A release build of both leaves out their symbol table (`strip = "symbols"` in `Cargo.toml`); a panic's log line still names its file and line.

The AppImage build extracts `resources/bin/upriv-daemon` and `resources/bin/libupriv_fuse.so` from the finished payload and compares both with `target/release/` before adding the launcher. A failed check stops the build and leaves the payload with the suffix `.invalid`. This check also runs with `--prepackaged`, which takes the supplied directory as is. For a local installation, copy the finished AppImage directly.

Artifacts: `dev/target/release/bundle/electron/` — `Upriv-<version>-linux-amd64.deb`, `Upriv-<version>-linux-x86_64.AppImage`.

## Windows packaging

| Artifact                          | Best for         | Notes                                                                                               |
| --------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------- |
| **NSIS setup** (`*-setup-*.exe`)  | Installed        | Per-user default: `%LOCALAPPDATA%\Programs\Upriv`; data under `%LOCALAPPDATA%\Upriv` (`installed`). |
| **Portable** (`*-portable-*.exe`) | USB / no install | Data in the Upriv folder beside the exe (or a `.upriv` beside it) when that folder is writable (`portable`). |

Build **on Windows** (Node 26.15.1 + Rust + VS Build Tools / MSVC, then `npm run electron:build:win`).
Cross-building Windows installers from Linux needs Wine + a Windows Rust target — **not** set up by default on the Linux workspace.

**Full walkthrough** (prerequisites, vcvars, icon embed, troubleshooting, CI/VM notes): **[`docs/WINDOWS-BUILD.md`](docs/WINDOWS-BUILD.md)**.

Artifacts land in the same folder: `dev/target/release/bundle/electron/`.

## macOS packaging

| Artifact               | Best for  | Notes                                                                                                                                                                                                               |
| ---------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DMG** (experimental) | Installed | Drag to Applications; data under Application Support (`installed`). **No portable target**. **Not notarized / no hardenedRuntime** in this scaffold — Gatekeeper will block unsigned builds until signing is added. |

Build **on a Mac** only (`electron-builder --mac`). Not cross-built from Linux/Windows. Treat macOS packaging as experimental until notarization is wired.

## Android

**No portable distribution.** The RN app keeps its data folder in a storage-access grant (Documents/Upriv by default), not beside the binary. Build and run: [`apps/mobile/README.md`](apps/mobile/README.md); requirements: PRD §3.6 / SDD §9.

## Third-party notices

Every package carries one text file naming the software of other authors it includes, each with its license, where its source is, and the notices its license asks to keep. App Info opens it (Info → App → Third-party notices). `scripts/third-party-notices.mjs` writes it from what the build includes, with no dependency of its own:

| Mode | Run by | Names | Lands in |
| --- | --- | --- | --- |
| `desktop` | `npm run build:notices` in `apps/electron`, which each of its packaging scripts (`pack`, `dist`, `dist:linux`, `dist:win`) runs first; it reads the package list of the window's last build | Rust crates of `upriv-daemon` (and `upriv-fuse` on Linux), npm packages of the window's bundle, fonts and pdf.js files, Electron (Chromium's notices stay in its `LICENSES.chromium.html`), the WinFsp installer on Windows, the libraries of the AppImage's `usr/lib` on Linux | `target/notices/desktop/THIRD-PARTY-NOTICES.txt` → `resources/` of each package |
| `android` | `npm run build:notices` in `apps/mobile`, which `npm run android` runs first | Rust crates of `upriv-ffi` for the Android targets, packages of the Metro bundle and of the PDF viewer page, the Android libraries Gradle resolves for the app, and the code of other authors inside their native libraries | `apps/mobile/modules/upriv-core/android/src/main/assets/third-party-notices.txt` (the module's build stops without it) |

`android` needs `apps/mobile/android` (`npx expo prebuild --platform android`) and the PDF viewer page (`npm run build:pdf-viewer`); it reads the Android libraries from Gradle's cache. Both read the Rust crates through `cargo metadata --locked`, which downloads those Cargo's cache lacks, at the versions `Cargo.lock` pins. Each mode also writes the stamp of its notices (`target/notices/desktop.sha256`, `target/notices/android.sha256`): the SHA-256 of the notices and of the files that pin what they list (`VERSION`, `rust-toolchain.toml`, `Cargo.lock`, the package lists the builds write, the npm lockfiles, and the Gradle file of the `upriv-core` module). A package is not built when it would hold no notices, or notices that no longer match their stamp: the desktop's `afterPack` and the module's Gradle build stop and name the mode's `npm run build:notices`. A component whose license, source, or license text the script cannot name stops it: what no manifest lists (fonts, files a build copies, native code inside the Android libraries, the AppImage's libraries) and what the Android libraries' POMs leave out are named in `scripts/notices/components.mjs`, and standard license texts are in `scripts/notices/licenses/`.

## Linux troubleshooting (AppImage / .deb)

| Symptom                                                                             | Likely cause                                             | Fix                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Want the OS folder                                                                      | `fuse3` is not installed yet                             | Select On and press **Install FUSE**. A saved On stays on across devices if you dismiss the offer at unlock.                         |
| AppImage: `setuid_sandbox_host` / Trace/breakpoint trap under `/tmp/.mount_Upriv-*` | Started without the wrapper; the FUSE mount is `nosuid` → `chrome-sandbox` useless | Start the `.AppImage` file itself: the wrapper keeps Chromium's user-namespace sandbox where allowed and falls back to `--no-sandbox` only when `$APPIMAGE` is set and user namespaces are blocked. `.deb` keeps `chrome-sandbox`. |
| AppImage won't start / sandbox error | Chromium sandbox vs AppArmor | Same as above (under `--no-sandbox` Chromium's OS renderer sandbox is off and `webPreferences.sandbox: true` keeps only the sandboxed preload; install `.deb` on Ubuntu 23.10+ for full OS sandboxing). Dev `npm run electron:dev` passes `--no-sandbox` (dev-only). |
| `upriv-daemon not found`                                                            | Release binary missing before pack                       | Run `npm run daemon:build:linux` or full `npm run electron:build`                                                                                   |
| Upriv fails to start with `GLIBC_2.xx not found`                                    | The daemon was built with a plain `cargo build`          | Build the packages with `npm run electron:build`, whose `daemon:build:linux` links against glibc 2.28                                               |
| Blank window on first `electron:dev`                                                | Vite still compiling                                     | Wait for port 1420 or reload once                                                                                                                   |
| FUSE / vault mount                                                                  | `/dev/fuse` not writable, or the mount helper missing    | Use **Install FUSE** if the system lacks `fuse3`. Check access to `/dev/fuse`. A missing `libupriv_fuse.so` needs a complete Upriv package. The in-app file manager still works. |
