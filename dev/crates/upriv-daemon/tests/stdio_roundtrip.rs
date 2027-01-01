//! Integration tests for stdio NDJSON protocol.

use std::io::{BufRead, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

fn spawn_daemon() -> std::process::Child {
    spawn_daemon_with_env(&[])
}

fn spawn_daemon_with_env(vars: &[(&str, &str)]) -> std::process::Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_upriv-daemon"));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Inherit stderr so daemon diagnostics surface when a test fails.
        .stderr(Stdio::inherit());
    for (key, value) in vars {
        command.env(key, value);
    }
    command.spawn().expect("spawn upriv-daemon")
}

fn read_line(reader: &mut impl BufRead) -> String {
    let mut line = String::new();
    reader.read_line(&mut line).expect("read stdout line");
    line.trim().to_string()
}

#[test]
fn startup_diagnostics_keep_account_paths_private() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("account-sentinel");
    std::fs::create_dir(&home).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_upriv-daemon"))
        .env("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &home)
        .env("UPRIV_DATA_FOLDER", home.join("missing"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.contains("account-sentinel"));
    assert!(!stderr.contains("app_home="));
}

#[test]
fn stdio_ready_and_daemon_ready_event() {
    let mut child = spawn_daemon();
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));

    let ready: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse ready");
    assert_eq!(ready["type"], "ready");

    let event: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse event");
    assert_eq!(event["type"], "event");
    assert_eq!(event["name"], "daemon_ready");
    assert_eq!(event["payload"]["version"], upriv_core::app_version());

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_invalid_json_returns_structured_error() {
    let mut child = spawn_daemon();
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    // Valid JSON object carrying an id, but not a well-formed request.
    writeln!(stdin, r#"{{"id":7,"nonsense":true}}"#).expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["id"], 7);
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["code"], "invalid_request");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_app_version_roundtrip() {
    let mut child = spawn_daemon_with_env(&[("UPRIV_DISTRIBUTION", "installed")]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":1,"method":"app_version","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["type"], "response");
    assert_eq!(response["id"], 1);
    assert_eq!(response["ok"], true);
    assert_eq!(response["result"]["version"], upriv_core::app_version());
    assert_eq!(response["result"]["distribution"], "installed");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_unknown_method_returns_structured_error() {
    let mut child = spawn_daemon();
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":2,"method":"nope","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["code"], "unknown_method");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_light_rpc_completes_while_vault_create_runs() {
    // Argon2 create runs off the stdin loop, so light RPCs answer before it finishes.
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    let create = serde_json::json!({
        "type": "request",
        "id": 1,
        "method": "vault_create",
        "params": {
            "password": "pass-word-ok",
            "kdf": { "memoryMib": 32, "passes": 1 },
            "settings": {
                "vault": {
                    "id": "concurrent-create",
                    "display_name": "Concurrent Create",
                    "order": 1
                },
                "storage": { "mode": "encrypted" }
            },
            "job": "stdio-concurrent-create"
        }
    });
    writeln!(stdin, "{create}").expect("write create");
    writeln!(
        stdin,
        r#"{{"type":"request","id":2,"method":"app_version","params":{{}}}}"#
    )
    .expect("write version");
    stdin.flush().expect("flush stdin");

    let started = std::time::Instant::now();
    let mut light_at: Option<Duration> = None;
    let mut create_at: Option<Duration> = None;
    let mut first_id: Option<u64> = None;

    while light_at.is_none() || create_at.is_none() {
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "timed out waiting for create + app_version responses"
        );
        let response: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
        let id = response["id"].as_u64().expect("id");
        if first_id.is_none() {
            first_id = Some(id);
        }
        if id == 2 {
            assert_eq!(response["ok"], true, "app_version={response}");
            light_at = Some(started.elapsed());
        } else if id == 1 {
            assert_eq!(
                response["ok"], true,
                "vault_create failed (cannot assert concurrency): {response}"
            );
            create_at = Some(started.elapsed());
        }
    }

    let light = light_at.expect("light");
    let heavy = create_at.expect("create");
    assert!(
        first_id == Some(2) || light < heavy.saturating_sub(Duration::from_millis(50)),
        "light RPC should not wait for full Argon2 create (first_id={first_id:?} light={light:?} create={heavy:?})"
    );
    assert!(
        light < Duration::from_secs(2),
        "app_version should stay snappy while create runs (light={light:?})"
    );

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_app_shutdown_exits_cleanly() {
    let mut child = spawn_daemon();
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":3,"method":"app_shutdown","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], true);
    // Electron ends stdin once the quit answered.
    drop(stdin);

    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(status) = child.try_wait().expect("poll daemon") {
            assert!(status.success());
            return;
        }
        if std::time::Instant::now() >= deadline {
            panic!("daemon did not exit after app_shutdown");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A daemon on `root` with the vault `left-open` open and one file written.
fn daemon_with_open_vault(
    root: &std::path::Path,
) -> (
    std::process::Child,
    std::process::ChildStdin,
    std::io::BufReader<std::process::ChildStdout>,
    std::process::ChildStderr,
) {
    upriv_core::initialize_data_folder(root).expect("initialize data folder");

    let mut child = Command::new(env!("CARGO_BIN_EXE_upriv-daemon"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", root)
        .env("UPRIV_DISTRIBUTION", "portable")
        .spawn()
        .expect("spawn upriv-daemon");
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");
    let stderr = child.stderr.take().expect("stderr");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    let requests = [
        serde_json::json!({
            "type": "request",
            "id": 1,
            "method": "vault_create",
            "params": {
                "password": "pass-word-ok",
                "kdf": { "memoryMib": 32, "passes": 1 },
                "settings": {
                    "vault": { "id": "left-open", "display_name": "Left Open", "order": 1 },
                    "storage": { "mode": "encrypted" }
                },
                "job": "stdio-left-open-create"
            }
        }),
        serde_json::json!({
            "type": "request",
            "id": 2,
            "method": "vault_open",
            "params": { "id": "left-open", "password": "pass-word-ok", "job": "stdio-left-open" }
        }),
        serde_json::json!({
            "type": "request",
            "id": 3,
            "method": "vault_fs_write",
            "params": { "id": "left-open", "path": "/note.txt", "contentB64": "aGVsbG8=" }
        }),
    ];
    for request in requests {
        writeln!(stdin, "{request}").expect("write request");
        stdin.flush().expect("flush stdin");
        let response: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
        assert_eq!(response["ok"], true, "{response}");
    }
    (child, stdin, stdout, stderr)
}

fn wait_for_exit(child: &mut std::process::Child) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = child.try_wait().expect("poll daemon") {
            break status;
        }
        assert!(std::time::Instant::now() < deadline, "daemon did not exit");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success());
}

/// The vault is closed on disk. Returns how many backups its closes wrote.
fn closed_vault_backups(root: &std::path::Path) -> usize {
    let upriv = root.join(".upriv");
    assert!(
        !upriv.join("runtime/left-open.lock").exists(),
        "the vault lock must be released"
    );
    let state = std::fs::read_to_string(upriv.join("state.json")).expect("read state");
    assert!(!state.contains("left-open"), "still recorded open: {state}");
    std::fs::read_dir(root.join("upriv-backups/left-open/rotating"))
        .map(|backups| {
            backups
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().ends_with(".zip"))
                .count()
        })
        .unwrap_or(0)
}

#[test]
fn stdio_losing_the_app_closes_open_vaults() {
    let root = tempfile::tempdir().expect("tempdir");
    let (mut child, stdin, stdout, stderr) = daemon_with_open_vault(root.path());

    // Every pipe to the app closes at once, as when the app is killed.
    drop(stdin);
    drop(stdout);
    drop(stderr);

    wait_for_exit(&mut child);
    assert_eq!(
        closed_vault_backups(root.path()),
        1,
        "the close must write its backup"
    );
}

#[cfg(unix)]
fn signal(child: &std::process::Child, name: &str) {
    let sent = Command::new("kill")
        .args([name, &child.id().to_string()])
        .status()
        .expect("send signal");
    assert!(sent.success());
}

/// A shutdown or a log-off signals the daemon and the app together, and the
/// app may be gone before it says anything: the vaults close with no backup.
#[cfg(unix)]
#[test]
fn stdio_a_system_shutdown_closes_the_vaults_once_the_app_is_gone() {
    for name in ["-TERM", "-HUP"] {
        let root = tempfile::tempdir().expect("tempdir");
        let (mut child, stdin, stdout, stderr) = daemon_with_open_vault(root.path());
        signal(&child, name);

        let mut call = caller(stdin, stdout);
        let read = call(
            "vault_fs_read",
            serde_json::json!({ "id": "left-open", "path": "/note.txt" }),
        );
        assert_eq!(read["ok"], true, "{read}");
        drop((call, stderr));
        wait_for_exit(&mut child);
        assert_eq!(closed_vault_backups(root.path()), 0, "{name}");
    }
}

/// Ctrl+C in the terminal the app was started from is a quit, not a shutdown.
#[cfg(unix)]
#[test]
fn stdio_a_terminal_interrupt_leaves_the_close_to_the_app() {
    let root = tempfile::tempdir().expect("tempdir");
    let (mut child, stdin, stdout, stderr) = daemon_with_open_vault(root.path());
    signal(&child, "-INT");
    drop((stdin, stdout, stderr));
    wait_for_exit(&mut child);
    assert_eq!(closed_vault_backups(root.path()), 1);
}

#[test]
fn stdio_close_now_quit_closes_open_vaults_with_no_backup() {
    let root = tempfile::tempdir().expect("tempdir");
    let (mut child, mut stdin, mut stdout, _stderr) = daemon_with_open_vault(root.path());

    writeln!(
        stdin,
        r#"{{"type":"request","id":8,"method":"vault_close_hurry","params":{{"id":"left-open"}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["running"], false, "{response}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":9,"method":"app_shutdown","params":{{"now":true}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], true, "{response}");
    drop(stdin);

    wait_for_exit(&mut child);
    assert_eq!(closed_vault_backups(root.path()), 0);
}

#[test]
fn stdio_a_quit_answers_job_status_while_it_closes_and_can_turn_into_close_now() {
    let root = tempfile::tempdir().expect("tempdir");
    let (mut child, mut stdin, mut stdout, _stderr) = daemon_with_open_vault(root.path());

    for request in [
        r#"{"type":"request","id":10,"method":"app_shutdown","params":{}}"#,
        r#"{"type":"request","id":11,"method":"job_status","params":{"job":"none"}}"#,
        r#"{"type":"request","id":12,"method":"app_shutdown","params":{"now":true}}"#,
    ] {
        writeln!(stdin, "{request}").expect("write request");
    }
    stdin.flush().expect("flush stdin");
    let mut answered = std::collections::BTreeSet::new();
    while answered.len() < 3 {
        let response: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
        assert_eq!(response["ok"], true, "{response}");
        answered.insert(response["id"].as_u64().expect("id"));
    }
    assert_eq!(answered, [10, 11, 12].into_iter().collect());
    drop(stdin);

    wait_for_exit(&mut child);
    // Closed either way: the hurry may land after a small vault already closed.
    assert!(closed_vault_backups(root.path()) <= 1);
}

/// Sends one request at a time, and answers with its response.
fn caller(
    mut stdin: std::process::ChildStdin,
    mut stdout: impl BufRead,
) -> impl FnMut(&str, serde_json::Value) -> serde_json::Value {
    move |method, params| {
        let request = serde_json::json!({
            "type": "request", "id": 20, "method": method, "params": params
        });
        writeln!(stdin, "{request}").expect("write request");
        stdin.flush().expect("flush stdin");
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response")
    }
}

#[test]
fn stdio_a_lost_index_is_rebuilt_from_its_blobs() {
    let root = tempfile::tempdir().expect("tempdir");
    let (mut child, stdin, stdout, _stderr) = daemon_with_open_vault(root.path());
    let mut call = caller(stdin, stdout);
    let closed = call("vault_close", serde_json::json!({ "id": "left-open" }));
    assert_eq!(closed["ok"], true, "{closed}");
    let index = root.path().join(".upriv/vaults/left-open/store/index");
    std::fs::write(index.join("root.idx.enc"), b"torn").expect("break primary");
    std::fs::write(index.join("root.idx.enc.copy"), b"torn").expect("break copy");

    let open =
        serde_json::json!({ "id": "left-open", "password": "pass-word-ok", "job": "stdio-reopen" });
    let refused = call("vault_open", open.clone());
    assert_eq!(
        refused["error"]["code"], "vault_index_unreadable",
        "{refused}"
    );
    let rebuilt = call(
        "vault_rebuild",
        serde_json::json!({ "id": "left-open", "password": "pass-word-ok", "job": "stdio-rebuild" }),
    );
    assert_eq!(rebuilt["ok"], true, "{rebuilt}");
    assert_eq!(rebuilt["result"]["unclaimed"], 0, "{rebuilt}");
    assert!(rebuilt["result"]["files"].as_u64().expect("files") >= 1);
    let opened = call("vault_open", open);
    assert_eq!(opened["ok"], true, "{opened}");
    let read = call(
        "vault_fs_read",
        serde_json::json!({ "id": "left-open", "path": "/note.txt" }),
    );
    assert_eq!(read["result"]["contentB64"], "aGVsbG8=", "{read}");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

/// The file manager sends the files of a batch together, each in a call of its
/// own.
#[test]
fn stdio_the_files_of_a_batch_sent_at_once_all_go_in() {
    const FILES: usize = 64;
    let root = tempfile::tempdir().expect("tempdir");
    let chosen = tempfile::tempdir().expect("tempdir");
    let (mut child, mut stdin, mut stdout, _stderr) = daemon_with_open_vault(root.path());
    for at in 0..FILES {
        let name = format!("{at}.txt");
        let file = chosen.path().join(&name);
        std::fs::write(&file, b"hello").expect("write source");
        let request = serde_json::json!({
            "type": "request",
            "id": at,
            "method": "vault_fs_import_os_file",
            "params": {
                "id": "left-open",
                "parentPath": "/",
                "name": name,
                "osPath": file,
                "sourceFolder": chosen.path(),
                "job": format!("stdio-batch-{at}")
            }
        });
        writeln!(stdin, "{request}").expect("write request");
    }
    stdin.flush().expect("flush stdin");
    let mut paths = std::collections::BTreeSet::new();
    for _ in 0..FILES {
        let imported: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
        assert_eq!(imported["ok"], true, "{imported}");
        let path = format!("/{}.txt", imported["id"]);
        assert_eq!(imported["result"]["path"], path);
        paths.insert(path);
    }
    assert_eq!(paths.len(), FILES);

    let mut call = caller(stdin, stdout);
    for path in paths {
        let read = call(
            "vault_fs_read",
            serde_json::json!({ "id": "left-open", "path": path }),
        );
        assert_eq!(read["result"]["contentB64"], "aGVsbG8=", "{read}");
    }

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

/// Every place `needle` starts in `bytes`.
fn places(bytes: &[u8], needle: &[u8]) -> Vec<usize> {
    (0..bytes.len())
        .filter(|&at| bytes[at..].starts_with(needle))
        .collect()
}

/// Exports the closed vault `left-open` into `out` with what `options` adds.
fn export_left_open(
    call: &mut impl FnMut(&str, serde_json::Value) -> serde_json::Value,
    out: &std::path::Path,
    options: serde_json::Value,
) -> std::path::PathBuf {
    let mut params = options;
    params["id"] = "left-open".into();
    params["destDir"] = serde_json::json!(out);
    params["job"] = "stdio-export".into();
    let exported = call("vault_export", params);
    assert_eq!(exported["ok"], true, "{exported}");
    exported["result"]["path"].as_str().expect("path").into()
}

/// The settings of a new vault made from an archive.
fn imported_settings() -> serde_json::Value {
    serde_json::json!({
        "vault": { "id": "brought-back", "display_name": "Brought Back", "order": 2 },
        "storage": { "mode": "encrypted" }
    })
}

#[test]
fn stdio_an_archive_asks_about_a_locked_file_then_goes_in_without_it() {
    let root = tempfile::tempdir().expect("tempdir");
    let out = tempfile::tempdir().expect("tempdir");
    let (mut child, stdin, stdout, _stderr) = daemon_with_open_vault(root.path());
    let mut call = caller(stdin, stdout);
    let kept = call(
        "vault_fs_write",
        serde_json::json!({ "id": "left-open", "path": "/kept.txt", "contentB64": "b2s=" }),
    );
    assert_eq!(kept["ok"], true, "{kept}");
    let closed = call("vault_close", serde_json::json!({ "id": "left-open" }));
    assert_eq!(closed["ok"], true, "{closed}");
    let archive = export_left_open(
        &mut call,
        out.path(),
        serde_json::json!({ "format": "plain_zip", "password": "pass-word-ok" }),
    );

    // The archive's list names an entry 46 bytes in; bit 0 of its flags, 8
    // bytes in, says a zip password locks it.
    let stem = archive.file_stem().expect("stem").to_string_lossy();
    let mut bytes = std::fs::read(&archive).expect("read archive");
    let name = format!("{stem}/left-open/note.txt");
    let listed = places(&bytes, name.as_bytes()).pop().expect("listed") - 46;
    bytes[listed + 8] |= 1;
    std::fs::write(&archive, bytes).expect("lock the entry");

    let probed = call(
        "vault_import_probe",
        serde_json::json!({ "kind": "zip", "archivePath": archive }),
    );
    assert_eq!(probed["result"]["kind"], "files_zip", "{probed}");
    assert_eq!(probed["result"]["vaultName"], "left-open", "{probed}");

    let mut import = serde_json::json!({
        "settings": imported_settings(),
        "password": "pass-word-ok",
        "kdf": { "memoryMib": 32, "passes": 1 },
        "archivePath": archive,
        "job": "stdio-import"
    });
    let asked = call("vault_import_files_zip", import.clone());
    assert_eq!(asked["error"]["code"], "import_blocked", "{asked}");
    assert_eq!(
        asked["error"]["details"],
        serde_json::json!({
            "count": 1,
            "items": [{ "path": "note.txt", "reason": "locked" }],
            "whole": false
        })
    );
    import["leaveOut"] = true.into();
    let imported = call("vault_import_files_zip", import);
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(imported["result"]["vault"]["id"], "brought-back");
    assert_eq!(imported["result"]["leftOut"], 1, "{imported}");
    assert_eq!(imported["result"]["unreadable"]["count"], 0, "{imported}");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_a_vault_copy_counts_its_damaged_parts_and_the_backups_left_out() {
    let root = tempfile::tempdir().expect("tempdir");
    let out = tempfile::tempdir().expect("tempdir");
    let (mut child, stdin, stdout, _stderr) = daemon_with_open_vault(root.path());
    let mut call = caller(stdin, stdout);
    // The close writes the vault's one backup.
    let closed = call("vault_close", serde_json::json!({ "id": "left-open" }));
    assert_eq!(closed["ok"], true, "{closed}");
    let archive = export_left_open(
        &mut call,
        out.path(),
        serde_json::json!({ "format": "store_zip", "includeBackups": "all" }),
    );

    // The start of each file's first piece is there twice: in the vault, and
    // in its backup.
    let mut bytes = std::fs::read(&archive).expect("read archive");
    let mut blobs = 0;
    let data = root.path().join(".upriv/vaults/left-open/store/data");
    for shard in std::fs::read_dir(data).expect("data").flatten() {
        for blob in std::fs::read_dir(shard.path()).expect("shard").flatten() {
            let blob = std::fs::read(blob.path()).expect("read blob");
            let copies = places(&bytes, &blob[4096..4096 + 24]);
            assert_eq!(copies.len(), 2);
            for at in copies {
                bytes[at] ^= 1;
            }
            blobs += 1;
        }
    }
    std::fs::write(&archive, bytes).expect("damage the copies");

    let probed = call(
        "vault_import_probe",
        serde_json::json!({ "kind": "zip", "archivePath": archive }),
    );
    assert_eq!(probed["result"]["kind"], "store", "{probed}");
    assert_eq!(probed["result"]["backupCount"], 1, "{probed}");
    let imported = call(
        "vault_import_store",
        serde_json::json!({
            "settings": imported_settings(),
            "archivePath": archive,
            "keepBackups": true,
            "job": "stdio-import"
        }),
    );
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(imported["result"]["partsDamaged"], blobs, "{imported}");
    assert_eq!(imported["result"]["backupsLeftOut"], 1, "{imported}");
    // The vault still opens, and a damaged file does not.
    let opened = call(
        "vault_open",
        serde_json::json!({ "id": "brought-back", "password": "pass-word-ok", "job": "stdio-open" }),
    );
    assert_eq!(opened["ok"], true, "{opened}");
    let read = call(
        "vault_fs_read",
        serde_json::json!({ "id": "brought-back", "path": "/note.txt" }),
    );
    assert_eq!(read["error"]["code"], "vault_file_unreadable", "{read}");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_app_settings_save_rejects_flattened_shape() {
    let mut child = spawn_daemon();
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    // Flattened ui/logging/app at the top level must fail — envelope is required.
    writeln!(
        stdin,
        r#"{{"type":"request","id":9,"method":"app_settings_save","params":{{"ui":{{"locale":"en","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["code"], "invalid_request");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_app_settings_save_wrote_true_roundtrip() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":11,"method":"app_settings_save","params":{{"settings":{{"ui":{{"locale":"en","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");

    let response: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse response");
    assert_eq!(response["ok"], true, "response={response}");
    assert_eq!(response["result"]["wrote"], true);

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

/// Every line the daemon writes to stdout, as it comes.
fn stdout_lines(stdout: std::process::ChildStdout) -> std::sync::mpsc::Receiver<String> {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).lines() {
            let Ok(line) = line else { return };
            if send.send(line).is_err() {
                return;
            }
        }
    });
    receive
}

/// The next line within 60 s: a daemon stuck on one of its own locks fails
/// the test instead of hanging it.
fn next_answer(lines: &std::sync::mpsc::Receiver<String>) -> serde_json::Value {
    let line = lines
        .recv_timeout(Duration::from_secs(60))
        .expect("the daemon answers");
    serde_json::from_str(&line).expect("parse answer")
}

#[test]
fn stdio_a_settings_file_with_fixes_answers_the_resolve_and_a_save_and_logs_once() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let settings = root.path().join(".upriv/app_settings.toml");
    let text = std::fs::read_to_string(&settings).expect("read settings");
    assert!(text.contains("level = \"info\""), "text={text}");
    let text = text
        .replacen("[ui]", "[ui]\nnot_an_upriv_key = 1", 1)
        .replacen("level = \"info\"", "level = 7", 1);
    std::fs::write(&settings, text).expect("write settings");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let lines = stdout_lines(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");
    let _ready = next_answer(&lines);
    let _event = next_answer(&lines);

    writeln!(
        stdin,
        r#"{{"type":"request","id":1,"method":"data_folder_resolve","params":{{"initialSettings":{{"locale":"en"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let resolve = next_answer(&lines);
    assert_eq!(resolve["ok"], true, "resolve={resolve}");
    assert_eq!(resolve["result"]["status"], "found", "resolve={resolve}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":2,"method":"app_settings_save","params":{{"settings":{{"ui":{{"locale":"es","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let save = next_answer(&lines);
    assert_eq!(save["ok"], true, "save={save}");

    let saved = std::fs::read_to_string(&settings).expect("read settings");
    assert!(!saved.contains("not_an_upriv_key"), "saved={saved}");
    let logs = std::fs::read_dir(root.path().join(".upriv/logs")).expect("logs folder");
    let logged: String = logs
        .map(|entry| std::fs::read_to_string(entry.expect("entry").path()).expect("read log"))
        .collect();
    assert_eq!(
        logged.matches("file_read_corrected").count(),
        1,
        "logged={logged}"
    );
    assert!(!logged.contains("not_an_upriv_key"), "logged={logged}");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_a_newer_settings_file_answers_the_settings_and_the_resolve_and_logs_once() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let settings = root.path().join(".upriv/app_settings.toml");
    let text = std::fs::read_to_string(&settings).expect("read settings");
    assert!(text.contains("format_version = 1"), "text={text}");
    let newer = text.replacen("format_version = 1", "format_version = 2", 1);
    std::fs::write(&settings, &newer).expect("write settings");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let lines = stdout_lines(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");
    let _ready = next_answer(&lines);
    let _event = next_answer(&lines);

    writeln!(
        stdin,
        r#"{{"type":"request","id":1,"method":"app_settings_get","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let loaded = next_answer(&lines);
    assert_eq!(loaded["ok"], true, "loaded={loaded}");
    assert_eq!(loaded["result"]["onDisk"], true, "loaded={loaded}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":2,"method":"data_folder_resolve","params":{{"initialSettings":{{"locale":"en"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let resolve = next_answer(&lines);
    assert_eq!(resolve["ok"], true, "resolve={resolve}");
    assert_eq!(resolve["result"]["status"], "found", "resolve={resolve}");
    assert_eq!(
        resolve["result"]["tooNew"],
        serde_json::json!([{ "file": "app_settings", "formatVersion": 2, "readsUpTo": 1 }]),
        "resolve={resolve}"
    );

    assert_eq!(
        std::fs::read_to_string(&settings).expect("read settings"),
        newer
    );
    let logs = std::fs::read_dir(root.path().join(".upriv/logs")).expect("logs folder");
    let logged: String = logs
        .map(|entry| std::fs::read_to_string(entry.expect("entry").path()).expect("read log"))
        .collect();
    assert_eq!(logged.matches("file_too_new").count(), 1, "logged={logged}");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_log_list_get_delete_roundtrip() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    // Persist settings + open logging session (emits app_settings_saved / app_started).
    writeln!(
        stdin,
        r#"{{"type":"request","id":20,"method":"app_settings_save","params":{{"settings":{{"ui":{{"locale":"en","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let save: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse save");
    assert_eq!(save["ok"], true, "save={save}");
    assert_eq!(save["result"]["wrote"], true);

    writeln!(
        stdin,
        r#"{{"type":"request","id":21,"method":"log_list","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let list: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse list");
    assert_eq!(list["ok"], true, "list={list}");
    let files = list["result"]["files"].as_array().expect("files array");
    assert!(
        !files.is_empty(),
        "expected at least one log file after app_settings_saved"
    );
    let filename = files[0]["filename"].as_str().expect("filename").to_string();
    assert!(filename.ends_with(".log"));
    assert!(
        files.iter().any(|f| f["isCurrent"] == true),
        "expected a current-* file in list"
    );

    writeln!(
        stdin,
        r#"{{"type":"request","id":22,"method":"log_get","params":{{"filename":"{filename}"}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let get: serde_json::Value = serde_json::from_str(&read_line(&mut stdout)).expect("parse get");
    assert_eq!(get["ok"], true, "get={get}");
    let content = get["result"]["file"]["content"].as_str().expect("content");
    assert!(
        content.contains("app_settings_saved") || content.contains("app_started"),
        "content={content}"
    );

    writeln!(
        stdin,
        r#"{{"type":"request","id":23,"method":"log_delete","params":{{"filenames":["{filename}"]}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let delete: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse delete");
    assert_eq!(delete["ok"], true, "delete={delete}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":24,"method":"log_delete","params":{{"filenames":["../escape.log"]}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let bad: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse bad delete");
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["error"]["code"], "invalid_request");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_log_list_mid_session_missing_root_is_not_found() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":30,"method":"app_settings_save","params":{{"settings":{{"ui":{{"locale":"en","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let save: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse save");
    assert_eq!(save["ok"], true, "save={save}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":31,"method":"data_folder_resolve","params":{{"initialSettings":{{"locale":"en"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let resolve: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse resolve");
    assert_eq!(resolve["ok"], true, "resolve={resolve}");

    std::fs::remove_dir_all(root.path().join(".upriv")).expect("remove .upriv");

    writeln!(
        stdin,
        r#"{{"type":"request","id":32,"method":"log_list","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let list: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse list");
    assert_eq!(list["ok"], false, "list={list}");
    assert_eq!(list["error"]["code"], "data_folder_not_found");

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

#[test]
fn stdio_log_list_mid_session_upriv_that_is_not_a_folder_is_not_found_and_stays() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let anchor = root.path().to_str().expect("utf8 path");

    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);

    writeln!(
        stdin,
        r#"{{"type":"request","id":40,"method":"app_settings_save","params":{{"settings":{{"ui":{{"locale":"en","theme":"dark","vault_list_sort":"order","vault_list_sort_direction":"asc","vault_list_view":"default","vault_list_search":"","last_opened_vault":"","vault_list_keep_search":true,"lifecycle_confirm_quit_now":true,"vault_list_show_create_button":true,"vault_list_show_search_button":true,"vault_list_show_sort_button":true,"vault_list_show_view_button":true,"vault_list_show_header_more_button":true,"vault_list_show_vault_more_button":true,"vault_list_show_vault_settings_button":true,"vault_list_show_group_settings_button":true,"always_show_hidden_vaults":false,"vault_list_show_drag":true,"vault_list_allow_drag_into_group":true,"file_manager_dock_expanded":false,"lifecycle_open_file_manager_on_open":false}},"logging":{{"enabled":true,"level":"info","entries_per_file":1000,"keep_last_entries":10000}}}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let save: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse save");
    assert_eq!(save["ok"], true, "save={save}");

    writeln!(
        stdin,
        r#"{{"type":"request","id":41,"method":"data_folder_resolve","params":{{"initialSettings":{{"locale":"en"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let resolve: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse resolve");
    assert_eq!(resolve["ok"], true, "resolve={resolve}");

    std::fs::remove_dir_all(root.path().join(".upriv")).expect("remove .upriv");
    std::fs::write(root.path().join(".upriv"), b"not upriv's").expect("a file named .upriv");

    writeln!(
        stdin,
        r#"{{"type":"request","id":42,"method":"log_list","params":{{}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush stdin");
    let list: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse list");
    assert_eq!(list["ok"], false, "list={list}");
    assert_eq!(list["error"]["code"], "data_folder_not_found");
    assert_eq!(
        std::fs::read(root.path().join(".upriv")).expect("read .upriv"),
        b"not upriv's"
    );

    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

/// Another process (here, this test) still holds vault `held`, as the core
/// of an app that went away does while it closes it. The open of `held`
/// waits on a thread of its own, so the open of `free` that comes after it
/// still runs on the unlock lane, and a stop ends the wait.
#[test]
fn stdio_an_open_waiting_for_another_process_leaves_other_vaults_free() {
    let root = tempfile::tempdir().expect("tempdir");
    upriv_core::initialize_data_folder(root.path()).expect("initialize data folder");
    let mut child = spawn_daemon_with_env(&[
        (
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            root.path().to_str().expect("utf8 path"),
        ),
        ("UPRIV_DISTRIBUTION", "portable"),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");
    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);
    let mut send = |request: serde_json::Value| {
        writeln!(stdin, "{request}").expect("write request");
        stdin.flush().expect("flush stdin");
    };

    for (id, vault) in [(1, "held"), (2, "free")] {
        send(serde_json::json!({
            "type": "request",
            "id": id,
            "method": "vault_create",
            "params": {
                "password": "pass-word-ok",
                "kdf": { "memoryMib": 32, "passes": 1 },
                "settings": {
                    "vault": { "id": vault, "display_name": vault, "order": id },
                    "storage": { "mode": "encrypted" }
                },
                "job": format!("stdio-create-{vault}")
            }
        }));
        let created: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse create");
        assert_eq!(created["ok"], true, "{created}");
    }
    let lock = root.path().join(".upriv/runtime/held.lock");
    let previous = std::sync::Arc::new(std::sync::Mutex::new(Some(
        upriv_core::lockfile::acquire_vault_lock(lock).expect("hold vault `held`"),
    )));
    // Were the wait to hold the lane again, the lock goes after a while, so
    // the order below fails the test instead of hanging it.
    let watchdog = std::sync::Arc::clone(&previous);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        watchdog.lock().expect("lock").take();
    });

    for (id, vault) in [(3, "held"), (4, "free")] {
        send(serde_json::json!({
            "type": "request",
            "id": id,
            "method": "vault_open",
            "params": { "id": vault, "password": "pass-word-ok", "job": format!("stdio-open-{vault}") }
        }));
    }
    let opened: serde_json::Value =
        serde_json::from_str(&read_line(&mut stdout)).expect("parse open");
    assert_eq!(opened["id"], 4, "`free` opens while `held` waits: {opened}");
    assert_eq!(opened["ok"], true, "{opened}");

    send(serde_json::json!({
        "type": "request",
        "id": 5,
        "method": "job_stop",
        "params": { "job": "stdio-open-held", "by": "user" }
    }));
    let mut answers = std::collections::HashMap::new();
    while answers.len() < 2 {
        let answer: serde_json::Value =
            serde_json::from_str(&read_line(&mut stdout)).expect("parse answer");
        answers.insert(answer["id"].as_u64().expect("id"), answer);
    }
    assert_eq!(answers[&5]["result"]["stopping"], false, "not started yet");
    assert_eq!(answers[&3]["ok"], false);
    assert_eq!(answers[&3]["error"]["code"], "job_stopped");

    previous.lock().expect("lock").take();
    child.kill().expect("kill daemon");
    child.wait().expect("wait on daemon");
}

/// Deleting the active folder requires the entire process to be idle.
#[test]
fn stdio_delete_active_default_leaves_no_logs_and_allows_setup_again() {
    let home = tempfile::tempdir().unwrap();
    let root = upriv_core::initialize_data_folder(home.path()).unwrap();
    let anchor = home.path().to_str().unwrap();
    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor),
        ("UPRIV_DISTRIBUTION", "portable"),
        ("UPRIV_DATA_FOLDER", ""),
    ]);
    let lines = stdout_lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let _ready = next_answer(&lines);
    let _event = next_answer(&lines);
    let mut call = |id: u32, method: &str, params: Value| {
        let request = json!({"type":"request","id":id,"method":method,"params":params});
        writeln!(stdin, "{request}").unwrap();
        stdin.flush().unwrap();
        let answer = next_answer(&lines);
        assert_eq!(answer["id"], id, "{answer}");
        assert_eq!(answer["ok"], true, "{answer}");
        answer["result"].clone()
    };
    let initial = json!({"initialSettings":{"locale":"en"}});
    let found = call(1, "data_folder_resolve", initial.clone());
    assert_eq!(found["source"], "default");
    assert_eq!(
        found["choice"],
        json!({ "kind": "fixed", "choice": "default" })
    );
    assert_eq!(found["rootPath"], root.root().to_str().unwrap());
    let probe = call(2, "data_folder_delete_probe", json!({}));
    assert_eq!(probe["inUse"], true);
    assert_eq!(probe["vaults"], 0);
    let deleted = call(
        3,
        "data_folder_delete",
        json!({"confirmation":probe["confirmation"],"mode":"keys","outsideBackups":false,"job":"delete-default"}),
    );
    assert_eq!(deleted["inUse"], true);
    assert!(!home.path().join(".upriv").exists());
    assert_eq!(
        call(4, "data_folder_resolve", initial.clone())["status"],
        "needs_setup"
    );
    assert!(!home.path().join(".upriv").exists());
    // Setup again lands where the rule does: the anchor holds no data folder
    // and is not named Upriv, so it makes `Upriv/` in it.
    call(5, "data_folder_apply", initial);
    assert!(home.path().join("Upriv/.upriv/app_settings.toml").is_file());
    child.kill().unwrap();
    child.wait().unwrap();
}

/// One launch of the daemon with its app home at `home`: `run` calls it, and
/// it is stopped after.
fn launch(home: &std::path::Path, run: impl FnOnce(&mut dyn FnMut(&str, Value) -> Value)) {
    let mut child = spawn_daemon_with_env(&[
        ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.to_str().unwrap()),
        ("UPRIV_DISTRIBUTION", "portable"),
        ("UPRIV_DATA_FOLDER", ""),
    ]);
    let mut stdout = std::io::BufReader::new(child.stdout.take().unwrap());
    let _ready = read_line(&mut stdout);
    let _event = read_line(&mut stdout);
    let mut call = caller(child.stdin.take().unwrap(), stdout);
    run(&mut |method, params| {
        let answer = call(method, params);
        assert_eq!(answer["ok"], true, "{method}: {answer}");
        answer["result"].clone()
    });
    child.kill().unwrap();
    child.wait().unwrap();
}

/// The list's order is what a launch follows: with the first data folder away
/// the next one opens, says so, and says when the first is back; the launch
/// after that opens the first again. A delete of the one in use leaves the
/// next one with nothing to say.
#[test]
fn stdio_the_first_data_folder_opens_again_once_it_is_back() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let (home, first, second) = (base.join("home"), base.join("first"), base.join("second"));
    for folder in [&home, &first, &second] {
        std::fs::create_dir(folder).unwrap();
    }
    for folder in [&first, &second] {
        upriv_core::initialize_data_folder(folder).unwrap();
    }
    let away = base.join("first-away");
    let path = |folder: &std::path::Path| folder.to_str().unwrap().to_owned();
    let row = |number: u32, name: &str, folder| {
        json!({
            "kind": "row", "number": number, "place": number, "name": name, "path": path(folder),
        })
    };
    let resolve = || json!({ "initialSettings": { "locale": "en" } });

    launch(&home, |call| {
        let device = call("device_info", json!({}))["id"].clone();
        let device = device.as_str().unwrap();
        let mut params = resolve();
        params["changes"] = json!({ "groups": { device: {
            "rows": [
                { "number": 1, "name": "First", "path": path(&first) },
                { "number": 2, "name": "Second", "path": path(&second) },
            ],
            "order": [1, 2, "default"],
            "next_number": 3,
        }}});
        let applied = call("data_folder_apply", params);
        assert_eq!(applied["rootPath"], path(&first));
        assert_eq!(applied["firstAway"], Value::Null);
    });

    std::fs::rename(&first, &away).unwrap();
    launch(&home, |call| {
        let failed = call("data_folder_resolve", resolve());
        assert_eq!(failed["status"], "choice_failed", "{failed}");
        let search = call("data_folder_search", json!({ "job": "stdio-search" }));
        assert_eq!(search["found"], row(2, "Second", &second));
        assert_eq!(search["switch"]["to"], row(2, "Second", &second));
        assert_eq!(search["switch"]["last"], row(1, "First", &first));
        assert_eq!(
            search["switch"]["skipped"]["choice"],
            row(1, "First", &first)
        );
        let found = call("data_folder_resolve", resolve());
        assert_eq!(found["rootPath"], path(&second));
        assert_eq!(found["choice"], row(2, "Second", &second));
        assert_eq!(found["switch"], Value::Null, "the search told it");
        assert_eq!(found["awaiting"], true);
        let still_away = call("data_folder_returned", json!({}));
        assert_eq!(still_away, json!({ "choice": null, "waiting": true }));

        std::fs::rename(&away, &first).unwrap();
        let back = call("data_folder_returned", json!({}));
        assert_eq!(
            back,
            json!({ "choice": row(1, "First", &first), "waiting": false })
        );
        let list = call("data_folder_list", json!({}));
        assert_eq!(
            list["inUse"],
            row(2, "Second", &second),
            "Upriv stays where it is"
        );
    });

    launch(&home, |call| {
        let found = call("data_folder_resolve", resolve());
        assert_eq!(found["rootPath"], path(&first));
        assert_eq!(found["choice"], row(1, "First", &first));
        assert_eq!(found["switch"]["to"], row(1, "First", &first));
        assert_eq!(found["switch"]["last"], row(2, "Second", &second));
        assert_eq!(found["awaiting"], false);

        let probe = call("data_folder_delete_probe", json!({ "row": 1 }));
        let deleted = call(
            "data_folder_delete",
            json!({
                "row": 1, "confirmation": probe["confirmation"], "mode": "none",
                "job": "stdio-delete-first",
            }),
        );
        assert_eq!(deleted["inUse"], true);
        let next = call("data_folder_resolve", resolve());
        assert_eq!(next["rootPath"], path(&second));
        assert_eq!(next["switch"], Value::Null, "the one used last is gone");
    });
}

/// A vault whose `store/` gave its place to a copy ended by itself: the next
/// save says so, the screen is told its name once, and the list shows it as
/// not locked normally. With the data folder gone the answer is that, and nothing is
/// taken from the list its resolve names.
#[test]
fn stdio_a_vault_whose_drive_changed_under_it_is_told_once() {
    let dir = tempfile::tempdir().unwrap();
    let (mut child, stdin, stdout, _stderr) = daemon_with_open_vault(dir.path());
    let mut call = caller(stdin, stdout);
    let resolve = json!({ "initialSettings": { "locale": "en" } });
    assert_eq!(
        call("data_folder_resolve", resolve)["result"]["status"],
        "found"
    );
    let quiet = json!({ "vaults": [], "fileNotices": [] });
    assert_eq!(call("vault_sessions_ended", json!({}))["result"], quiet);

    let upriv = dir.path().join(".upriv");
    let away = dir.path().join("away");
    std::fs::rename(&upriv, &away).unwrap();
    let lost = call("vault_sessions_ended", json!({}));
    assert_eq!(lost["error"]["code"], "data_folder_not_found", "{lost}");
    std::fs::rename(&away, &upriv).unwrap();

    let vault = upriv.join("vaults/left-open");
    std::fs::rename(vault.join("store"), vault.join("taken")).unwrap();
    std::fs::create_dir(vault.join("store")).unwrap();
    let write = json!({ "id": "left-open", "path": "/more.txt", "contentB64": "aGVsbG8=" });
    let refused = call("vault_fs_write", write);
    assert_eq!(refused["error"]["code"], "vault_drive_lost", "{refused}");
    let told = call("vault_sessions_ended", json!({}));
    assert_eq!(
        told["result"],
        json!({
            "vaults": [{ "id": "left-open", "displayName": "Left Open" }],
            "fileNotices": [],
        })
    );
    assert_eq!(call("vault_sessions_ended", json!({}))["result"], quiet);

    std::fs::remove_dir(vault.join("store")).unwrap();
    std::fs::rename(vault.join("taken"), vault.join("store")).unwrap();
    let list = call("vault_list", json!({}));
    let row = &list["result"]["vaults"][0];
    assert_eq!(row["session"], Value::Null, "{list}");
    assert_eq!(row["uncleanClose"], true, "{list}");
    child.kill().unwrap();
    child.wait().unwrap();
}

/// The daemon of an app home whose list holds `first`, then `second`, with a
/// read of `first` that never ends: a pipe with nothing on its other end stands
/// in the place of its settings, as a drive that hangs without an error.
#[cfg(unix)]
struct Hanging {
    _dir: tempfile::TempDir,
    first: std::path::PathBuf,
    second: std::path::PathBuf,
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    lines: std::sync::mpsc::Receiver<String>,
}

#[cfg(unix)]
impl Hanging {
    fn start() -> Self {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (home, first, second) = (base.join("home"), base.join("first"), base.join("second"));
        std::fs::create_dir(&home).unwrap();
        for folder in [&first, &second] {
            std::fs::create_dir(folder).unwrap();
            upriv_core::initialize_data_folder(folder).unwrap();
        }
        launch(&home, |call| {
            let device = call("device_info", json!({}))["id"].clone();
            call(
                "data_folder_apply",
                json!({
                    "initialSettings": { "locale": "en" },
                    "changes": { "groups": { device.as_str().unwrap(): {
                        "rows": [
                            { "number": 1, "name": "First", "path": first },
                            { "number": 2, "name": "Second", "path": second },
                        ],
                        "order": [1, 2, "default"],
                        "next_number": 3,
                    }}},
                }),
            );
        });
        let settings = first.join(".upriv/app_settings.toml");
        std::fs::remove_file(&settings).unwrap();
        let path = std::ffi::CString::new(settings.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);

        let mut child = spawn_daemon_with_env(&[
            ("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.to_str().unwrap()),
            ("UPRIV_DISTRIBUTION", "portable"),
            ("UPRIV_DATA_FOLDER", ""),
        ]);
        let lines = stdout_lines(child.stdout.take().unwrap());
        let _ready = next_answer(&lines);
        let _event = next_answer(&lines);
        let mut hanging = Self {
            _dir: dir,
            first,
            second,
            stdin: child.stdin.take().unwrap(),
            child,
            lines,
        };
        hanging.send(1, "data_folder_resolve", resolve_params());
        hanging
    }

    fn send(&mut self, id: u64, method: &str, params: Value) {
        let request = json!({ "type": "request", "id": id, "method": method, "params": params });
        writeln!(self.stdin, "{request}").unwrap();
        self.stdin.flush().unwrap();
    }

    /// The next answer is the one to the request `id`.
    fn answer(&self, id: u64) -> Value {
        let answer = next_answer(&self.lines);
        assert_eq!(answer["id"], id, "{answer}");
        answer
    }

    fn call(&mut self, id: u64, method: &str, params: Value) -> Value {
        self.send(id, method, params);
        let answer = self.answer(id);
        assert_eq!(answer["ok"], true, "{method}: {answer}");
        answer["result"].clone()
    }
}

#[cfg(unix)]
fn resolve_params() -> Value {
    json!({ "initialSettings": { "locale": "en" } })
}

/// The person gives up a data folder whose opening hangs: what was waiting
/// for it answers, the list loads, and another data folder opens and stays
/// open, also once the one that hung answers.
#[cfg(unix)]
#[test]
fn stdio_a_data_folder_that_hangs_can_be_given_up() {
    let mut daemon = Hanging::start();
    daemon.send(2, "vault_list", json!({}));
    // Two openings that wait behind it.
    daemon.send(13, "data_folder_resolve", resolve_params());
    let mut again = resolve_params();
    again["open"] = json!(1);
    daemon.send(14, "data_folder_apply", again);
    assert!(daemon
        .lines
        .recv_timeout(Duration::from_millis(500))
        .is_err());
    let idle = daemon.call(3, "job_status", json!({ "job": "stdio-none" }));
    assert_eq!(idle["running"], false);
    daemon.call(4, "job_stop", json!({ "job": "stdio-none", "by": "user" }));

    daemon.send(5, "data_folder_give_up", json!({}));
    let mut answers = std::collections::BTreeMap::new();
    for _ in 0..5 {
        let answer = next_answer(&daemon.lines);
        answers.insert(answer["id"].as_u64().unwrap(), answer);
    }
    assert_eq!(answers[&5]["result"]["choice"]["number"], 1, "{answers:?}");
    assert_eq!(answers[&5]["result"]["ended"], json!([]));
    for opening in [1, 13, 14] {
        let code = &answers[&opening]["error"]["code"];
        assert_eq!(code, "data_folder_unavailable", "{opening}");
    }
    // It came after: no data folder is in use, and it looked for none.
    assert_eq!(answers[&2]["ok"], true, "{answers:?}");

    let list = daemon.call(6, "data_folder_list", json!({}));
    assert_eq!(list["inUse"], Value::Null);
    let first = json!({ "list": "data_folder", "path": daemon.first });
    let status = daemon.call(7, "folder_status", first);
    assert_eq!(status["state"], "not_responding", "{status}");

    let mut open = resolve_params();
    open["open"] = json!(2);
    let applied = daemon.call(8, "data_folder_apply", open);
    assert_eq!(applied["rootPath"], json!(daemon.second));
    let found = daemon.call(9, "data_folder_resolve", resolve_params());
    assert_eq!(found["rootPath"], json!(daemon.second));

    // The first one answers after all: nobody waits for it any longer.
    let settings = daemon.first.join(".upriv/app_settings.toml");
    drop(std::fs::File::options().write(true).open(settings).unwrap());
    std::thread::sleep(Duration::from_millis(300));
    let settings = daemon.call(10, "app_settings_get", json!({}));
    assert_eq!(settings["rootPath"], json!(daemon.second), "{settings}");
    let list = daemon.call(11, "data_folder_list", json!({}));
    assert_eq!(list["inUse"]["number"], 2, "{list}");

    daemon.call(12, "app_shutdown", json!({}));
    drop(daemon.stdin);
    wait_for_exit(&mut daemon.child);
}

/// A quit while the data folder hangs answers, and the process ends, though
/// nobody gave that data folder up.
#[cfg(unix)]
#[test]
fn stdio_a_data_folder_that_hangs_holds_no_quit() {
    let mut daemon = Hanging::start();
    daemon.call(2, "app_shutdown", json!({}));
    drop(daemon.stdin);
    wait_for_exit(&mut daemon.child);
}
