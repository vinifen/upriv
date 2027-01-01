# upriv-core

Shared Rust library for Upriv. All vault logic lives here; `upriv-daemon` / `upriv-ffi` are thin adapters over **`upriv-rpc`** (same CORE handlers).

```bash
cd dev
cargo test -p upriv-core
```

See `dev/docs/ARCHITECTURE.md` and `dev/docs/sdd.md` §4.

## Modules

| Module | Role |
|--------|------|
| `settings/` | App `.upriv/app_settings.toml`, per-vault `vaults/<id>/vault_settings.toml`, vault groups, edit policy, list saves |
| `device` | This device's ID and system; it reads no name of the computer or phone |
| `paths/stored` | Account-relative paths and owner-side expansion |
| `folder_list/` | Per-device folder lists: model and order, path rules, the walk to the first folder that works, the file with a folder's ID and name, the look on other drives, the data folder list file, unlocked folder and backup layouts |
| `volumes` | The other drives mounted now, and which of them can hold a caller up |
| `folder_probe` | Time-limited folder checks, one thread per stuck folder |
| `held_folder` | A folder held open, told apart from any other that takes its path |
| `vault/` | List / create / open / close / rename / delete, in-app file manager (`fs`), export / import, backups, password and Unlock effort rewrap, `plain/` (`plain_text` folders and their records), unlocked folder attach, data folder apply and search, in-RAM `.7z`, data-folder export |
| `store/` | At-rest ciphertext: header (Argon2id wrap on 4 lanes, the Unlock effort in `kdf.rs`), sealed index (AES-SIV names), XChaCha20-Poly1305 chunks |
| `sys_memory` | The free RAM the system reports, checked before an Argon2id derive and an in-RAM `.7z` |
| `session/` | Open session keys in RAM, unlock throttle, the sessions core ends when their drive goes away |
| `clipboard` | The sensitive clipboard: the bridge the daemon or the phone sets, and each open vault's last copy, cleared at its close while still in place |
| `mount/` | Linux FUSE host, Windows WinFsp |
| `paths/` | Layout, launch resolution of the data folder, reserved paths, `initialize_data_folder` |
| `logging/` | Structured `.upriv/logs/` writers |
| `runtime_state` / `lockfile` | `.upriv/state.json` open records and `runtime/<id>.lock` (unclean closes, plain-text folders) |
| `host_fs` | Filesystem access, including Android storage-access trees |
| `time/`, `error` | UTC stamps; `UprivError` / `Result` |
| `app_version()` | From repo-root `VERSION` via `build.rs` |

## Data folder at launch

```rust
use upriv_core::{resolve_data_folder, ResolveDataFolder, ResolveDataFolderOptions};

let outcome = resolve_data_folder(ResolveDataFolderOptions::default())?;
```

Order (see `paths/resolve.rs`):

1. **Explicit** path / `UPRIV_DATA_FOLDER` — wins over the list for the whole process and must be valid; nothing is written for it.
2. **The first choice of this device's data folder list** (`.upriv-data-folders.toml` in the app home, `folder_list/data_folder.rs`; a device with no group uses Default). Once one is open it stays the answer for the run (`paths/opened.rs`):
   - **Default** holding a `.upriv` → `Found` (`source` `default`). None there → `ChoiceFailed` while this device has rows to try, else `NeedsSetup` (the first run).
   - **A row** that answers as a data folder → `Found` (`source` `row`). One that does not → `ChoiceFailed`.
   - On `ChoiceFailed` the UI runs `search_data_folder` while the person may pick; the first of the list that answers opens for this run, and the list stays as it is. The resolve after a data folder is lost while Upriv runs lands here too. Core keeps the data folder in use (`data_folder_entered`); the RPC resolve that finds it lost ends every vault still open there (`leave_lost_data_folder`), and the search waits for a close or an open still running there before it switches.
3. A `.upriv` folder is a data folder whatever it holds (`app_settings.toml` missing or unparsable is written with its defaults by `resolve_data_folder` and an apply, the second renamed aside first; `chosen_data_folder`, which every request and log line uses, writes nothing). An entry named `.upriv` that is not a folder is no data folder and is never touched: its row reads `unrecognized`, and an apply there fails `DataFolderUnrecognized`. A list file that does not parse is renamed aside, and a new list starts with this device on Default.

**Default** (`paths/distribution.rs`, env `UPRIV_DISTRIBUTION`) is the app home:

| Kind | Default and app home |
|------|----------------------|
| `portable` | Beside AppImage / exe |
| `installed` | User data dir (`~/.local/share/upriv`, …) |
| `dev` | `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` (`dev/`) |

`suggested_data_folder()` (`~/Documents/Upriv`) is where Add folder's picker starts on desktop — daemon RPC `data_folder_suggested_path` / `DataFolderService.suggestedPath()`.

**How Default is searched** (see `resolve_data_folder` / Electron `daemon.ts`):

| Distribution | Behavior |
|--------------|----------|
| `installed` | Exact Default folder only |
| `portable` / `dev` with `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` | Exact Default folder only |
| Env unset (daemon only) | `discover_data_folder_upward` (walk parents upward) |

### `.upriv-data-folders.toml` (app home)

The data folder list: one TOML table per device (`[devices.<id>]`: `system`, `order`, `next_number`, `rows`) and `[last_used]`, the choice each device opened last. It exists only while it holds a group, and holds no secrets. `data_folder_list` reads it, and `data_folder_apply` saves a change to it under its lock and opens a folder of it: the one the person asked for, or the first. It reads through the tolerant reader (`settings/tolerant.rs`) like every settings file.

## Logging

Structured **app** logs via **`log_event` / `Logger`** under `.upriv/logs/` (React reads via `LogService` / RPC). Format/names: SDD §3.1 Logs. Mid-session integrity: `.agent/AGENT.md`.

```rust
use upriv_core::logging::{ensure_logging_session, log_event, LoggerOptions, LogLevel, Logger};
use upriv_core::app_version;

// Product call sites (daemon / core):
log_event(
    LogLevel::Info,
    "app_started",
    &[("version", app_version())],
);

// Or direct writer (tests, before the first data folder):
let options = LoggerOptions::new("/path/to/.upriv/logs");
let log = Logger::open(options)?;
log.info("app_started", &[("version", app_version())]);

let _ = ensure_logging_session(); // daemon: open session from settings + data folder
```

RPC: `log_list` (metadata), `log_get` (one file + content), `log_delete` (active `current-*` allowed).

- Soft empty list only **before the first data folder** of this process. After `data_folder_ready`, a missing `.upriv`, or one that is not a folder → typed `DataFolderNotFound` (not `Ok([])`).
- Session clears on NeedsSetup / a missing root; `ensure_logs_dir` never recreates a missing `.upriv` (leaf `logs` only after validate). See `logging/session.rs` + `writer.rs`.
