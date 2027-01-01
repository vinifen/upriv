//! Upriv backend process for the Electron shell.
//!
//! Speaks newline-delimited JSON over stdin/stdout (no TCP port). The Electron
//! main process spawns this binary with piped stdio and proxies renderer calls.
//!
//! **Concurrency:** each call runs on its lane ([`Lane`]), and only
//! [`Lane::Control`] runs on the stdin loop: it answers from memory, so the
//! progress and the stop of a job get through whatever a drive does. Electron
//! matches responses by `id`.
//! - `upriv-light`: the data folder, settings, the vault list, groups, logs,
//!   and the file manager's writes, one at a time, in the order they come.
//! - `upriv-argon2`: short unlocks (`vault_open`, `vault_create`), one Argon2
//!   at a time. An open first waits on an `upriv-open-wait` thread of its own
//!   for the core of an app that went away to let go of its vault, so that
//!   wait holds no lane.
//! - `upriv-fs-io`: close and the quit (`app_shutdown`).
//! - `upriv-keys`: the password change and its Finish, the Unlock effort change,
//!   and the rebuild: the work that changes a closed vault's keys or header.
//! - `upriv-delete`: the delete of a vault or of its backups, one at a time.
//! - `upriv-blobs-update`: the pass after an open that brings every blob in
//!   line with the vault: its key copy the header's, its size rounded or not.
//! - `upriv-pack`: zip and `.7z` import, vault and backup export. One at a time.
//! - `upriv-data-folder`: the zip of the whole data folder. Work it refuses on
//!   the other lanes answers at once instead of waiting behind the copy.
//! - `upriv-import`: the file manager's imports and deletes, Overwrite files,
//!   and the look at what an import chose. Many threads: each file waits on one
//!   until the group it goes into the vault with is on the disk, while the core
//!   streams only a few files at a time.
//! - `upriv-folder`: the calls that reach a folder of a list (a row's status,
//!   an unlocked folder's attach, the backup folders). Several threads, so the
//!   rows of a list check side by side; a folder that stopped answering holds
//!   one of them, never stdin.
//! - `upriv-read`: the file manager's reads (a file's bytes by range for the
//!   editor, an image, a PDF, or a player; a whole file, the tree, a path, the
//!   search). A read waits for its vault's session while it seals; four
//!   threads, so that wait holds no other vault's reads.
//!
//! A lane of several threads starts each one when a call finds the others
//! busy, so a lane nobody uses holds none.
//!
//! **Quit:** the first `app_shutdown` runs on the close lane. With a vault
//! open, a normal quit gets there through the light lane, so the writes sent
//! before it land before the vaults close. A Close now
//! hurries from stdin first, so it never waits behind a close already on that
//! lane: as the first call (the quit dialog's Close now), or as a second one
//! sent while a normal quit runs, which then answers at once. Electron ends
//! stdin once the first one answers.
//!
//! **System shutdown or log-off:** the system asks every process to end, this
//! one and the app, and may take the app down first. This one lives until the
//! app ends its stdin, and closes what is left as Close now
//! ([`session_end`]).

mod clipboard;
mod plain_watch;
mod session_end;
mod wire;
mod worker_pool;

use std::io::{self, BufRead, Write};
use std::panic::{self, AssertUnwindSafe};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::json;
use upriv_rpc::{lane_of, Lane, RpcErrorBody, RpcRequest, SHUTDOWN_METHOD};
use wire::{handle_request, WireIn, WireOut};
use worker_pool::WorkerPool;

struct WireLine(String);

impl Drop for WireLine {
    fn drop(&mut self) {
        upriv_rpc::wipe_rpc_string(&mut self.0);
    }
}

/// Reject absurdly large request lines before parsing them.
///
/// Easy to spot / change: bump this constant (or delete the guard below) if a
/// real command ever needs a bigger single-line payload.
///
/// The largest one is a `vault_fs_write`: its text in base64, and 1 MiB for the
/// rest of the line.
const MAX_REQUEST_LINE_BYTES: usize =
    (upriv_core::VAULT_FS_TEXT_MAX_BYTES as usize).div_ceil(3) * 4 + (1 << 20);

enum LaneJob {
    Request {
        id: u64,
        request: RpcRequest,
    },
    /// Drain the queue and exit the worker (sent once on process shutdown).
    Shutdown,
}

fn write_out(stdout: &Mutex<io::Stdout>, message: &WireOut) -> io::Result<()> {
    let line = WireLine(serde_json::to_string(message)?);
    let mut guard = stdout
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    writeln!(guard, "{}", line.0)?;
    guard.flush()
}

/// Wire error `{ ok: false, error: { code: "invalid_request", ... } }`.
fn invalid_request(id: u64, message: String) -> WireOut {
    WireOut::Response {
        id,
        ok: false,
        result: None,
        error: Some(RpcErrorBody {
            code: "invalid_request".to_string(),
            message,
            details: None,
        }),
    }
}

fn internal_error_response(id: u64) -> WireOut {
    WireOut::Response {
        id,
        ok: false,
        result: None,
        error: Some(RpcErrorBody {
            code: "internal_error".into(),
            message: "internal error while handling request".into(),
            details: None,
        }),
    }
}

/// Best-effort `id` recovery so a caller waiting on a Promise gets a structured
/// error instead of hanging until its timeout. Returns `None` when the line is
/// too malformed to even locate an id.
fn extract_request_id(raw: &str) -> Option<u64> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    value.get("id")?.as_u64()
}

/// For anything that can run after the app is gone: `eprintln!` panics once
/// the stderr pipe has no reader, and the vaults still have to be closed.
fn log_stderr(message: std::fmt::Arguments<'_>) {
    let _ = writeln!(io::stderr(), "[upriv-daemon] {message}");
}

fn run_request_caught(id: u64, request: RpcRequest) -> WireOut {
    let name = request.method.clone();
    panic::catch_unwind(AssertUnwindSafe(|| handle_request(id, request))).unwrap_or_else(|_| {
        upriv_core::session::log_request_panic(&name);
        internal_error_response(id)
    })
}

/// How long the exit waits for the calls of the light lane. One stuck on a
/// dead drive must not hold the core open.
const LIGHT_LANE_GRACE: Duration = Duration::from_secs(5);

/// The most threads of the folder lane: enough for the rows of a list to check
/// side by side while a stuck drive holds one.
const FOLDER_LANE_SLOTS: usize = 4;

/// The most threads of the read lane: one vault's reads go on while another
/// vault's wait for its session, even with a player's reads among those
/// waiting.
const READ_LANE_SLOTS: usize = 4;

/// The most threads of the import lane. The app sends up to 64 files of a
/// batch at once, so two batches fit, with room for a password test and a
/// delete beside them.
const IMPORT_LANE_SLOTS: usize = 2 * 64 + 8;

/// Run one call and send its answer. `false` ends the thread that ran it: at
/// the quit, or once the app is gone.
fn answer(job: LaneJob, stdout: &Mutex<io::Stdout>) -> bool {
    let LaneJob::Request { id, request } = job else {
        return false;
    };
    let response = run_request_caught(id, request);
    let sent = write_out(stdout, &response);
    if let Err(error) = &sent {
        let worker = thread::current();
        let name = worker.name().unwrap_or("worker");
        log_stderr(format_args!("{name} stdout error: {error}"));
    }
    sent.is_ok()
}

/// A lane of one thread. `run` answers as [`answer`] does.
fn spawn_named_worker(
    thread_name: &'static str,
    run: impl Fn(LaneJob) -> bool + Send + 'static,
) -> (Sender<LaneJob>, JoinHandle<()>) {
    let (tx, rx) = mpsc::channel::<LaneJob>();
    let handle = thread::Builder::new()
        .name(thread_name.into())
        .spawn(move || while rx.recv().is_ok_and(&run) {})
        .unwrap_or_else(|_| panic!("spawn {thread_name} worker"));
    (tx, handle)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("[upriv-daemon] fatal stdout error: {error}");
        std::process::exit(1);
    }
}

fn run() -> io::Result<()> {
    session_end::outlive_the_app();
    // Disable core dumps and same-user process tracing before any vault keys
    // enter memory.
    upriv_core::harden_process_memory();
    // Windows: no DLL from the current folder or `PATH`.
    #[cfg(windows)]
    upriv_core::mount::restrict_dll_search();
    // A panic inside this hook would abort the process, and the app may be
    // gone already: [`log_stderr`] never panics.
    panic::set_hook(Box::new(|info| {
        upriv_core::session::note_panic(info.location());
        log_stderr(format_args!("worker panic"));
    }));
    // Pin distribution once after spawn env is in place (Electron sets UPRIV_*).
    let _ = upriv_core::init_app_distribution();
    plain_watch::install();
    clipboard::install();

    let stdout = Arc::new(Mutex::new(io::stdout()));
    let answers = || {
        let stdout = Arc::clone(&stdout);
        move |job| answer(job, &stdout)
    };
    let (argon2_tx, argon2_join) = spawn_named_worker("upriv-argon2", answers());
    let (lifecycle_tx, lifecycle_join) = spawn_named_worker("upriv-fs-io", answers());
    let (keys_tx, keys_join) = spawn_named_worker("upriv-keys", answers());
    let (delete_tx, delete_join) = spawn_named_worker("upriv-delete", answers());
    let (blobs_update_tx, blobs_update_join) = spawn_named_worker("upriv-blobs-update", answers());
    let (pack_tx, pack_join) = spawn_named_worker("upriv-pack", answers());
    let (data_folder_tx, data_folder_join) = spawn_named_worker("upriv-data-folder", answers());
    let (light_tx, light_join) = spawn_named_worker("upriv-light", {
        let (answer, lifecycle_tx) = (answers(), lifecycle_tx.clone());
        move |job| match &job {
            // A quit that came this way goes on to the close lane.
            LaneJob::Request { request, .. } if request.method == SHUTDOWN_METHOD => {
                lifecycle_tx.send(job).is_ok()
            }
            _ => answer(job),
        }
    });
    let pool = |thread_name, most| WorkerPool::new(thread_name, most, answers());
    let mut folder_lane = pool("upriv-folder", FOLDER_LANE_SLOTS);
    let mut read_lane = pool("upriv-read", READ_LANE_SLOTS);
    let mut import_lane = pool("upriv-import", IMPORT_LANE_SLOTS);

    write_out(&stdout, &WireOut::Ready)?;
    write_out(
        &stdout,
        &WireOut::Event {
            name: "daemon_ready".to_string(),
            payload: json!({ "version": upriv_core::app_version() }),
        },
    )?;

    // Set once the first `app_shutdown` went to the close lane.
    let mut shutting_down = false;
    let stdin = io::stdin();
    // A write that fails means the app is gone, the same as stdin ending.
    for line in stdin.lock().lines() {
        // Lines carry passwords and file bytes; wipe each one when its iteration ends.
        let line = match line {
            Ok(value) => WireLine(value),
            Err(error) => {
                log_stderr(format_args!("stdin read error: {error}"));
                break;
            }
        };

        let trimmed = line.0.trim();
        if trimmed.is_empty() {
            continue;
        }

        if trimmed.len() > MAX_REQUEST_LINE_BYTES {
            eprintln!(
                "[upriv-daemon] request line too large: {} bytes (max {MAX_REQUEST_LINE_BYTES})",
                trimmed.len()
            );
            if let Some(id) = extract_request_id(trimmed) {
                let refused = invalid_request(id, "request line too large".to_string());
                if write_out(&stdout, &refused).is_err() {
                    break;
                }
            }
            continue;
        }

        let inbound: WireIn = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(error) => {
                log_stderr(format_args!(
                    "invalid request JSON at line {}, column {}",
                    error.line(),
                    error.column()
                ));
                if let Some(id) = extract_request_id(trimmed) {
                    let refused = invalid_request(id, format!("invalid request JSON: {error}"));
                    if write_out(&stdout, &refused).is_err() {
                        break;
                    }
                }
                continue;
            }
        };

        // The parsed request now owns its strings. Wipe the wire copy before dispatch.
        drop(line);
        match inbound {
            WireIn::Request { id, method, params } => {
                let request = RpcRequest::new(method, params);
                let mut lane = lane_of(&request.method);
                if request.method == SHUTDOWN_METHOD {
                    if shutting_down {
                        // Close now while the quit runs: hurry it, answer now.
                        upriv_rpc::hurry_shutdown();
                        let hurried = WireOut::Response {
                            id,
                            ok: true,
                            result: Some(json!(null)),
                            error: None,
                        };
                        if write_out(&stdout, &hurried).is_err() {
                            break;
                        }
                        continue;
                    }
                    shutting_down = true;
                    // Close now straight from the quit dialog: hurry from here
                    // at once. On the close lane it waits behind any close
                    // already running, which would not hurry until then.
                    if upriv_rpc::shutdown_is_now(&request.params) {
                        upriv_rpc::hurry_shutdown();
                    } else if upriv_core::vault_activity_blocks_root_switch() {
                        lane = Lane::Light;
                    }
                }
                if request.method == "vault_open" {
                    let tx = argon2_tx.clone();
                    let out = Arc::clone(&stdout);
                    let waiting =
                        thread::Builder::new()
                            .name("upriv-open-wait".into())
                            .spawn(move || {
                                upriv_rpc::vault_open_wait(&request.params);
                                if tx.send(LaneJob::Request { id, request }).is_err() {
                                    let _ = write_out(&out, &internal_error_response(id));
                                }
                            });
                    if waiting.is_err() && write_out(&stdout, &internal_error_response(id)).is_err()
                    {
                        break;
                    }
                    continue;
                }
                let job = LaneJob::Request { id, request };
                let taken = match lane {
                    Lane::Control => {
                        if !answer(job, &stdout) {
                            break;
                        }
                        continue;
                    }
                    Lane::Light => light_tx.send(job).is_ok(),
                    Lane::Argon2 => argon2_tx.send(job).is_ok(),
                    Lane::Lifecycle => lifecycle_tx.send(job).is_ok(),
                    Lane::Keys => keys_tx.send(job).is_ok(),
                    Lane::Delete => delete_tx.send(job).is_ok(),
                    Lane::BlobsUpdate => blobs_update_tx.send(job).is_ok(),
                    Lane::Pack => pack_tx.send(job).is_ok(),
                    Lane::Import => import_lane.send(job),
                    Lane::DataFolder => data_folder_tx.send(job).is_ok(),
                    Lane::Folder => folder_lane.send(job),
                    Lane::Read => read_lane.send(job),
                };
                if !taken && write_out(&stdout, &internal_error_response(id)).is_err() {
                    break;
                }
            }
        }
    }

    // The light calls already sent end first, and a quit among them reaches
    // the close lane.
    let _ = light_tx.send(LaneJob::Shutdown);
    let deadline = Instant::now() + LIGHT_LANE_GRACE;
    while !light_join.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }

    // The app left without `app_shutdown`: a crash, a kill, or a quit that did
    // not wait. Do what that call does, so the next launch finds the vaults
    // closed. A quit already on the close lane finishes before the join below.
    // A system on its way down does not wait for backups: Close now, also for
    // a quit already running.
    let now = session_end::began();
    if now {
        upriv_rpc::hurry_shutdown();
    }
    if !shutting_down {
        let _ = run_request_caught(0, RpcRequest::new(SHUTDOWN_METHOD, json!({ "now": now })));
    }

    // Finish in-flight work before flushing logs / exiting.
    let _ = argon2_tx.send(LaneJob::Shutdown);
    drop(argon2_tx);
    if let Err(error) = argon2_join.join() {
        log_stderr(format_args!("argon2 worker join panicked: {error:?}"));
    }
    let _ = lifecycle_tx.send(LaneJob::Shutdown);
    drop(lifecycle_tx);
    if let Err(error) = lifecycle_join.join() {
        log_stderr(format_args!("fs-io worker join panicked: {error:?}"));
    }
    for (name, tx, join) in [
        ("keys", keys_tx, keys_join),
        ("delete", delete_tx, delete_join),
        ("blobs-update", blobs_update_tx, blobs_update_join),
    ] {
        let _ = tx.send(LaneJob::Shutdown);
        drop(tx);
        if let Err(error) = join.join() {
            log_stderr(format_args!("{name} worker join panicked: {error:?}"));
        }
    }
    let _ = pack_tx.send(LaneJob::Shutdown);
    drop(pack_tx);
    if let Err(error) = pack_join.join() {
        log_stderr(format_args!("pack worker join panicked: {error:?}"));
    }
    let _ = data_folder_tx.send(LaneJob::Shutdown);
    drop(data_folder_tx);
    if let Err(error) = data_folder_join.join() {
        log_stderr(format_args!("data-folder worker join panicked: {error:?}"));
    }
    // A call stuck on a dead drive must not hold the core open: these workers
    // are left to the process exit rather than joined. A read writes nothing
    // the next launch needs.
    drop((folder_lane, read_lane));
    for worker in import_lane.close() {
        if let Err(error) = worker.join() {
            log_stderr(format_args!("import worker join panicked: {error:?}"));
        }
    }
    // Let healthy in-flight folder probes finish unlinking their temporary
    // `.upriv-check-*` files before exit, while capping the wait so a dead
    // drive never holds shutdown open.
    upriv_core::folder_probe::wait_for_active_probes(Duration::from_secs(1));
    // A plain-text wipe still running ends before the core exits: one a job
    // the quit stopped began after `app_shutdown` answered, and after Close
    // now any other. Electron stops the core once its grace runs out, and the
    // next launch finishes what is left.
    upriv_core::wait_for_partials();

    upriv_core::logging::flush_logging_session();
    Ok(())
}
