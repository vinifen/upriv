# 🔐 Upriv

**Encrypted vaults you control** — files stay ciphertext on disk (`store/`). Open in a session, lock when you’re done. Export a normal **`.zip` of that ciphertext** (recommended), a portable **`.7z`**, or, with your password, a **plain-text `.zip`** that takes your files out as they are.

> [!WARNING]
> **Upriv is in beta.** The vault format may change before `1.0.0`, and a later version may not open vaults made by this one. Keep another copy of anything you cannot lose. Before you update, export each vault as a portable `.7z`: the encrypted `.zip` and the backups stay in the format of the version that wrote them.

| | |
|---|---|
| **Version** | `0.1.0-beta.1` ([`VERSION`](VERSION)) |
| **Desktop** | Electron + React + Rust daemon |
| **Mobile** | Expo / React Native + UniFFI (`upriv-ffi`) |
| **Runs on** | Windows 10 or newer (64-bit) · Linux with glibc 2.28 or newer (Debian 10, Ubuntu 20.04, RHEL 8, and later) · Android 9 or newer |
| **UI languages** | English · Português (Brasil) · Español |

> **Today:** greenfield. One store format (`format_version` 1). Data folder setup, settings, per-device folder lists, vault list, create, groups, open/close, the in-app file manager, unlocked folders (Linux FUSE, Windows WinFsp, installed when they are turned on), zip and `.7z` import/export, and backups talk to live `upriv-core`. Password change and Unlock effort change are live on a closed vault.

---

## ✨ What it does

- 📁 **Folder lists** — each device keeps its own ordered list of data, unlocked, and backup folders, and Upriv uses the first one that works, so a drive that comes back is used again by itself; repair if a data folder is incomplete
- 🗂️ **Vault list** — create, group, sort, search, hide, open / lock
- 🔑 **Unlock** — Argon2id + AEAD at rest
- 📦 **Export** — `.zip` of `store/` (envelope only), `.7z` (weaker offline guessing), or a plain-text `.zip` (not encrypted, clearly marked)
- 🖥️📱 **Same product** — shared domain package `@upriv/shared` on desktop and mobile

**Security stance (short):** default mode never leaves a decrypted vault tree on ordinary disk. Details: [`.agent/SECURITY-CRYPTO.md`](.agent/SECURITY-CRYPTO.md) · [`.agent/SECURITY-PLAINTEXT.md`](.agent/SECURITY-PLAINTEXT.md).

---

## 🚀 Quick start

Everything runs from **`dev/`**.

### 1. Prerequisites

- **Node.js 26.15.1** — `cd dev && nvm use` (see `dev/.nvmrc`)
- **Rust 1.94.0** — rustup picks it up from `dev/rust-toolchain.toml`
- **Desktop:** Linux (or Windows / macOS for packaging)
- **Mobile Android:** JDK + Android SDK / emulator or device with Android 9 or newer

### 2. Install dependencies (once)

```bash
cd dev

npm ci --prefix js-lint
npm ci --prefix apps/shared
npm ci --prefix apps/desktop
npm ci --prefix apps/electron
npm ci --prefix apps/mobile
```

`npm ci` installs exactly what each lockfile pins. Nothing installs at the `dev/` root.

### 3. Run

```bash
cd dev

./r d                # Electron + Vite + upriv-daemon (wipes Vite cache)
./r m                # Expo / Metro (wipes cache)
./r m -a             # same, then open Android

./r h                # all commands
```

Same via npm: `npm run desktop` · `npm run mobile`. `npm run mobile -- -a` opens Android. `npm run mobile:android` is a native rebuild, not that command.

| Want… | Command |
|--------|---------|
| Desktop app | `./r d` |
| Mobile (Expo) | `./r m` |
| Mobile on Android | `./r m -a` |
| Vite renderer alone (no Electron, so every call fails with `shell_unavailable`) | `npm run dev` (from `dev/`) |
| Lint + tests | `./r c` |

---

## 🏗️ Build

### Desktop (Linux)

```bash
cd dev
npm run electron:build
# → .deb + .AppImage in target/release/bundle/electron/
```

| Artifact | Use |
|----------|-----|
| **`.deb`** | Ubuntu / Debian install (preferred; does not install `fuse3`) |
| **`.AppImage`** | Portable; starts without system `libfuse2` |

### Desktop (Windows)

Build **on Windows** (not cross-compiled from Linux by default):

```bash
cd dev
npm run electron:build:win
```

Guide: [`dev/docs/WINDOWS-BUILD.md`](dev/docs/WINDOWS-BUILD.md).

### Mobile (Android release APK)

```bash
cd dev/apps/mobile
npx expo prebuild --platform android   # applies app.json and plugins/ to android/
npm run build:ffi                      # libupriv_ffi.so, the core, for each Android ABI
npm run build:pdf-viewer               # the PDF viewer page, in the module's assets
npm run build:notices                  # the third-party notices, in the module's assets
cd android
./gradlew assembleRelease
# → app/build/outputs/apk/release/app-release.apk
```

`build:ffi` needs the Android NDK and `cargo-ndk` ([`dev/docs/VERSIONS.md`](dev/docs/VERSIONS.md)). The Gradle build stops when the library, the page, or the notices are missing or no longer match their sources. Expo Go loads no native library and runs on mocks.

A release is signed with the Upriv release key, never with the debug key every React Native project shares. The key lives outside the repository, in `~/.upriv-signing/`: `upriv-release.p12`, with its password in `upriv-release.properties`. The first release build that finds neither makes the key with a random password and prints its SHA-256, and every later build prints the SHA-256 of the key it signs with. The SHA-256 can be published; the folder cannot. Back up the folder and keep it private: every later version must be signed with the same key to install over the one people already have. To build on another machine, copy the folder to the same place.

To keep the password in a password manager instead, delete `upriv-release.properties` and type the password for each build:

```bash
( read -rs -p 'Key password: ' ORG_GRADLE_PROJECT_uprivReleaseStorePassword; echo; export ORG_GRADLE_PROJECT_uprivReleaseStorePassword; ./gradlew assembleRelease )
```

A build that finds a password and no key stops rather than make a new key. `-PuprivReleaseKeyDir=<absolute path>` uses another folder. Debug builds keep the shared debug key.

---

## ✅ Quality gate

```bash
cd dev
./r c     # rustfmt + clippy + tsc + eslint + prettier + cargo/vitest tests
./r f     # auto-fix formatters where possible
./r t     # tests only
```

---

## 📂 Repository map

```text
upriv/
├── README.md                 ← you are here
├── VERSION                   # product SemVer
├── CONTRIBUTING.md
├── SECURITY.md
├── .agent/                   # AI + security contracts
├── docs/gitflow/             # branches, commits, PRs
└── dev/                      # ← all implementation
    ├── README.md             # deep workspace / packaging notes
    ├── r, r.cmd, r.ps1       # ./r d | m | c | … (bash, cmd, PowerShell)
    ├── apps/
    │   ├── desktop/          # React UI
    │   ├── electron/         # Electron shell
    │   ├── mobile/           # Expo / RN
    │   └── shared/           # @upriv/shared
    ├── crates/
    │   ├── upriv-core/       # crypto + vault I/O
    │   ├── upriv-rpc/        # shared RPC handlers
    │   ├── upriv-daemon/     # desktop sidecar
    │   └── upriv-ffi/        # mobile UniFFI
    └── docs/                 # PRD · SDD · ARCHITECTURE · VERSIONS
```

---

## Third-party notice

WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos. The Windows setup and the portable app ship the official unmodified WinFsp installer and ask to install it when encrypted vaults' unlocked folders are turned on. Declining leaves that switch unchanged. Repository: https://github.com/winfsp/winfsp

## 📚 Docs

| Doc | What |
|-----|------|
| [`dev/README.md`](dev/README.md) | Workspace layout, packaging matrix, Linux troubleshooting |
| [`dev/docs/ARCHITECTURE.md`](dev/docs/ARCHITECTURE.md) | How the pieces fit |
| [`dev/docs/prd.md`](dev/docs/prd.md) · [`sdd.md`](dev/docs/sdd.md) | Requirements & design |
| [`dev/docs/VERSIONS.md`](dev/docs/VERSIONS.md) | Pinned Node / Rust / Expo / Electron |
| [`dev/docs/LOCALE.md`](dev/docs/LOCALE.md) | i18n policy |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`docs/gitflow/`](docs/gitflow/README.md) | How we ship changes |
| [`SECURITY.md`](SECURITY.md) | Private vulnerability reports |
| [`.agent/AGENT.md`](.agent/AGENT.md) | Context for AI agents |

---

## 🌐 Language policy

| Scope | Language |
|-------|----------|
| Docs, config, code, logs | **English** |
| App UI | i18n → `dev/apps/shared/locales/{en,pt-BR,es}.json` |

---

## 💬 One-liner for contributors

```bash
cd dev && nvm use && \
  npm ci --prefix js-lint && \
  npm ci --prefix apps/shared && \
  npm ci --prefix apps/desktop && \
  npm ci --prefix apps/electron && \
  npm ci --prefix apps/mobile && \
  ./r c && ./r d
```
