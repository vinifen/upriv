use serde::{Deserialize, Serialize};
use serde_json::Value;

use upriv_rpc::{handle_rpc, zeroize_json_value, RpcErrorBody, RpcRequest};

/// Stdio transport envelope (`type: "request"`). Fields map 1:1 to `RpcRequest` in `upriv-rpc`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireIn {
    Request {
        id: u64,
        method: String,
        #[serde(default)]
        params: Value,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireOut {
    Ready,
    Response {
        id: u64,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<RpcErrorBody>,
    },
    Event {
        name: String,
        payload: Value,
    },
}

impl Drop for WireOut {
    fn drop(&mut self) {
        if let WireOut::Response {
            result: Some(value),
            ..
        } = self
        {
            zeroize_json_value(value);
        }
    }
}

/// Methods whose whole call is Argon2id. Handled on the daemon `upriv-argon2`
/// worker so light RPCs (`app_settings_*`, groups, list, …) are not blocked on
/// stdin.
///
/// Still one Argon2 at a time: single worker + `upriv_core::session::with_unlock_lock`.
/// A long `.7z` pack or import takes that lock only for the Argon2 moment.
/// The rest of the job runs on `upriv-pack`, not on this worker and not on
/// the close worker.
pub fn is_argon2_bound_method(method: &str, _params: &Value) -> bool {
    matches!(method, "vault_open" | "vault_create" | "vault_ingest_open")
}

/// A `vault_open` whose vault the core of an app that went away still holds.
/// It waits on a thread of its own ([`upriv_rpc::vault_open_wait`]), with no
/// time limit, and joins the `upriv-argon2` worker after, so opens and
/// creates of other vaults do not queue behind that wait.
pub fn waits_before_lane(method: &str, params: &Value) -> bool {
    method == "vault_open" && upriv_rpc::vault_open_must_wait(params)
}

/// Close and plaintext-folder work that waits for a sync pass. Own worker so
/// a lock is not stuck behind a multi-minute import, export, or password
/// change, and stdin is not stuck behind a pass.
pub fn is_lifecycle_io_method(method: &str) -> bool {
    matches!(
        method,
        "vault_close"
            | "vault_discard_import"
            | "vault_plain_sync"
            | "vault_plain_held_answer"
            | "vault_plain_send"
            | "vault_plain_unsend"
    )
}

/// The work that unlocks a closed vault to change it: the password change
/// and its Finish, the Unlock effort change, the Storage change, and the
/// rebuild. Own worker: rewriting every file must not sit ahead of another
/// vault's close, and two changes of one vault never run side by side.
/// Argon2 inside the call still takes `with_unlock_lock` only for the derive.
pub fn is_keys_io_method(method: &str) -> bool {
    matches!(
        method,
        "vault_change_password"
            | "vault_change_password_finish"
            | "vault_change_kdf"
            | "vault_change_storage"
            | "vault_rebuild"
    )
}

/// The delete of a vault, its backups, or a whole data folder, one at a time.
/// Own worker: its overwrite must not sit ahead of a close, and Delete now
/// (`job_hurry`) answers on stdin while it runs.
pub fn is_delete_io_method(method: &str) -> bool {
    matches!(
        method,
        "vault_delete" | "backup_delete" | "data_folder_delete"
    )
}

/// The pass after an open that brings every blob in line with the vault: its
/// key copy the header's, its size rounded or not. Own worker: it runs beside
/// the session, one blob at a time, and must not wait behind a long export or
/// a password change.
pub fn is_blobs_update_io_method(method: &str) -> bool {
    method == "vault_blobs_update"
}

/// The import that makes a vault or fills a closed one, portable export, the
/// wipes of what a crashed plain-text export or session left, a save of the
/// closed `store/`, and a backup export. The file manager's imports use
/// [`is_import_io_method`] so they can run beside each other.
pub fn is_pack_io_method(method: &str) -> bool {
    matches!(
        method,
        "vault_import_store"
            | "vault_import_7z"
            | "vault_import_files_zip"
            | "vault_import_os_path"
            | "vault_import_into"
            | "vault_export"
            | "vault_unfinished_sweep"
            | "vault_plain_leftover_remove"
            | "backup_write"
            | "backup_move"
            | "backup_export"
    )
}

/// The calls that reach a folder of a list: the status of a row, the search
/// for a data folder that answers, the look at those that were away, the look
/// at the drive of each open vault, where an unlock would put a vault's files,
/// an encrypted vault's unlocked folder after its open, and listing, pinning,
/// naming, and forgetting backups; the sizes Info measures by walking every
/// file of a vault or of the data folder, and the files renamed aside it
/// lists there, and the room an import needs on the data folder's drive.
/// A folder can be a sleeping or dead drive, and a walk of many files takes
/// long on a slow one, so they stay off stdin, where a stop and Close now
/// arrive, on a lane of several threads, so the rows of a list check side by
/// side. The backups themselves run on the close and pack lanes, and their
/// deletes on the delete lane.
pub fn is_folder_method(method: &str) -> bool {
    matches!(
        method,
        "folder_status"
            | "data_folder_search"
            | "data_folder_returned"
            | "vault_sessions_ended"
            | "vault_unlocked_destination"
            | "vault_unlocked_folder_attach"
            | "backup_list"
            | "backup_preview"
            | "backup_destinations"
            | "backup_save"
            | "backup_rename"
            | "backup_folder_forget"
            | "vault_disk_usage"
            | "data_folder_size"
            | "quarantined_file_list"
            | "import_room"
            | "clipboard_check_expired"
            | "data_folder_delete_probe"
            | "data_folder_backup_trees"
    )
}

/// The file manager's reads of an open vault: a file's bytes by range (the
/// editor's, an image's, a PDF's, and a player's, which reads all the time it
/// plays), a whole file, the tree, a path, the search, and what an open tab or
/// the explorer asks. Each waits for its vault's session while that session
/// seals (an import, a close), so it stays off stdin, where `job_status`,
/// `job_stop`, and Close now arrive. Its writes stay on stdin, in the order
/// they come: stdin runs a write to its end before it reads the next request,
/// and the app sends a read that must see a write once that write answered
/// (the phone's lanes, the same as these, keep only the second). Several
/// threads, so a vault whose session is busy does not hold another vault's
/// reads.
pub fn is_read_method(method: &str) -> bool {
    matches!(
        method,
        "vault_fs_read_range"
            | "vault_fs_read"
            | "vault_fs_list"
            | "vault_fs_stat"
            | "vault_fs_search"
            | "vault_fs_problems"
            | "vault_fs_preview_fits"
            | "vault_fs_revision"
            | "vault_fs_unclaimed_list"
            | "vault_fs_os_path"
    )
}

/// One vault file copied in from the operating system, the look at what was
/// chosen before an import (a `.7z`'s password test, a folder's walk), and the
/// file manager's deletes, whose overwrite of what they let go of can take
/// long. Many threads, so a batch of files waits for the disk together, and
/// neither a look nor a delete waits behind it. A stop for any still reaches
/// stdin.
pub fn is_import_io_method(method: &str) -> bool {
    matches!(
        method,
        "vault_fs_import_os_file"
            | "vault_import_probe"
            | "vault_fs_delete"
            | "vault_fs_unclaimed_delete"
    )
}

/// The zip of the whole data folder, and the copy of a phone's private data
/// folder into the one it selects. Own worker: an import, export, or backup it
/// refuses answers at once instead of queuing behind a copy of every vault.
pub fn is_data_folder_io_method(method: &str, params: &Value) -> bool {
    method == "data_folder_export"
        || (method == "data_folder_apply"
            && params.get("adoptPrivateRoot").and_then(Value::as_bool) == Some(true))
}

/// Which off-stdin worker runs this method.
///
/// Android `CoreLanes` in `UprivCoreModule.kt` gives each method the same
/// lane; a test here reads its table and checks every method.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeavyLane {
    Argon2,
    Lifecycle,
    Keys,
    Delete,
    BlobsUpdate,
    Pack,
    Import,
    DataFolder,
    Folder,
    Read,
}

pub fn heavy_lane(method: &str, params: &Value) -> Option<HeavyLane> {
    if is_argon2_bound_method(method, params) {
        return Some(HeavyLane::Argon2);
    }
    // A normal quit closes every vault, and closing may take long. On the
    // close lane, after any close already running, stdin stays free for
    // `job_status`, `job_stop`, and a Close now that hurries the quit.
    if method == SHUTDOWN_METHOD {
        return Some(HeavyLane::Lifecycle);
    }
    if is_lifecycle_io_method(method) {
        return Some(HeavyLane::Lifecycle);
    }
    if is_keys_io_method(method) {
        return Some(HeavyLane::Keys);
    }
    if is_delete_io_method(method) {
        return Some(HeavyLane::Delete);
    }
    if is_blobs_update_io_method(method) {
        return Some(HeavyLane::BlobsUpdate);
    }
    if is_import_io_method(method) {
        return Some(HeavyLane::Import);
    }
    if is_pack_io_method(method) {
        return Some(HeavyLane::Pack);
    }
    if is_data_folder_io_method(method, params) {
        return Some(HeavyLane::DataFolder);
    }
    if is_folder_method(method) {
        return Some(HeavyLane::Folder);
    }
    if is_read_method(method) {
        return Some(HeavyLane::Read);
    }
    None
}

/// Off-stdin work: Argon2, a ciphertext export zip, a long OS-path import, vault close, or vault delete.
pub fn is_heavy_method(method: &str, params: &Value) -> bool {
    heavy_lane(method, params).is_some()
}

/// Quit: Electron sends it once (with `now` for the quit dialog's Close now),
/// and again with `now` when the person chooses Close now while a normal quit runs.
pub const SHUTDOWN_METHOD: &str = "app_shutdown";

pub fn handle_request(id: u64, method: String, params: Value) -> WireOut {
    let mut response = handle_rpc(RpcRequest { method, params });
    WireOut::Response {
        id,
        ok: response.ok,
        result: response.result.take(),
        error: response.error.take(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argon2_worker_is_only_short_unlocks() {
        let empty = Value::Null;
        // Only an open that names a vault can wait before the lane.
        assert!(!waits_before_lane("vault_open", &empty));
        assert!(!waits_before_lane("vault_create", &empty));
        assert!(is_argon2_bound_method("vault_open", &empty));
        assert!(is_argon2_bound_method("vault_ingest_open", &empty));
        assert!(is_lifecycle_io_method("vault_discard_import"));
        assert!(is_argon2_bound_method("vault_create", &empty));
        assert!(!is_argon2_bound_method("vault_export", &empty));
        assert!(!is_argon2_bound_method("vault_import_7z", &empty));
        assert!(!is_argon2_bound_method("vault_import_store", &empty));
        assert!(!is_argon2_bound_method("vault_close", &empty));
        assert!(!is_argon2_bound_method("app_settings_save", &empty));
        assert!(!is_argon2_bound_method("vault_list", &empty));
        assert!(!is_heavy_method("vault_close_phase", &empty));
        assert!(!is_argon2_bound_method("app_shutdown", &empty));
        assert_eq!(
            heavy_lane("app_shutdown", &empty),
            Some(HeavyLane::Lifecycle)
        );
        assert!(!is_argon2_bound_method("vault_fs_import_os_file", &empty));
        assert!(is_import_io_method("vault_fs_import_os_file"));
        assert!(!is_pack_io_method("vault_fs_import_os_file"));
        assert!(is_heavy_method("vault_fs_import_os_file", &empty));
        assert!(is_heavy_method("vault_import_store", &empty));
        assert!(is_heavy_method("vault_import_7z", &empty));
        assert!(is_lifecycle_io_method("vault_close"));
        for method in [
            "vault_change_password",
            "vault_change_password_finish",
            "vault_change_kdf",
            "vault_change_storage",
            "vault_rebuild",
        ] {
            assert!(!is_lifecycle_io_method(method), "{method}");
            assert!(!is_argon2_bound_method(method, &empty), "{method}");
            assert_eq!(
                heavy_lane(method, &empty),
                Some(HeavyLane::Keys),
                "{method}"
            );
        }
        assert_ne!(
            heavy_lane("vault_close", &empty),
            heavy_lane("vault_change_password", &empty)
        );
        // Both deletes share one lane: one runs at a time.
        assert_eq!(heavy_lane("vault_delete", &empty), Some(HeavyLane::Delete));
        assert_eq!(heavy_lane("backup_delete", &empty), Some(HeavyLane::Delete));
        assert_eq!(
            heavy_lane("vault_blobs_update", &empty),
            Some(HeavyLane::BlobsUpdate)
        );
        // Close now answers on stdin, beside the close it hurries.
        assert_eq!(heavy_lane("vault_close_hurry", &empty), None);
        assert_eq!(
            heavy_lane("vault_close", &empty),
            Some(HeavyLane::Lifecycle)
        );
        assert_eq!(heavy_lane("vault_import_7z", &empty), Some(HeavyLane::Pack));
        assert_eq!(
            heavy_lane("vault_fs_import_os_file", &empty),
            Some(HeavyLane::Import)
        );
        assert_eq!(
            heavy_lane("vault_import_files_zip", &empty),
            Some(HeavyLane::Pack)
        );
        assert_eq!(
            heavy_lane("vault_import_os_path", &empty),
            Some(HeavyLane::Pack)
        );
        assert_eq!(
            heavy_lane("vault_import_into", &empty),
            Some(HeavyLane::Pack)
        );
        assert_eq!(
            heavy_lane("vault_import_store", &empty),
            Some(HeavyLane::Pack)
        );
        assert_eq!(heavy_lane("backup_write", &empty), Some(HeavyLane::Pack));
        assert_eq!(heavy_lane("backup_export", &empty), Some(HeavyLane::Pack));
        for method in [
            "folder_status",
            "data_folder_search",
            "data_folder_returned",
            "vault_sessions_ended",
            "vault_unlocked_destination",
            "vault_unlocked_folder_attach",
            "backup_list",
            "backup_save",
            "backup_rename",
            "backup_folder_forget",
            "vault_disk_usage",
            "data_folder_size",
            "quarantined_file_list",
            "import_room",
            "clipboard_check_expired",
        ] {
            assert_eq!(
                heavy_lane(method, &empty),
                Some(HeavyLane::Folder),
                "{method}"
            );
        }
        assert_eq!(
            heavy_lane("data_folder_export", &empty),
            Some(HeavyLane::DataFolder)
        );
        assert_eq!(
            heavy_lane("data_folder_delete", &empty),
            Some(HeavyLane::Delete)
        );
        assert_eq!(
            heavy_lane("data_folder_delete_probe", &empty),
            Some(HeavyLane::Folder)
        );
        assert_eq!(
            heavy_lane("data_folder_backup_trees", &empty),
            Some(HeavyLane::Folder)
        );
        // A `.7z` password test and the copy of a phone's data folder are
        // jobs: off stdin, so their stop gets through.
        assert_eq!(
            heavy_lane("vault_import_probe", &empty),
            Some(HeavyLane::Import)
        );
        // So are the file manager's deletes, whose overwrite a stop ends.
        for method in ["vault_fs_delete", "vault_fs_unclaimed_delete"] {
            assert_eq!(
                heavy_lane(method, &empty),
                Some(HeavyLane::Import),
                "{method}"
            );
        }
        let adopting = serde_json::json!({ "adoptPrivateRoot": true, "job": "copy" });
        assert_eq!(
            heavy_lane("data_folder_apply", &adopting),
            Some(HeavyLane::DataFolder)
        );
        assert_eq!(heavy_lane("data_folder_apply", &empty), None);
        // A read that waits for a busy session holds a read thread, never stdin.
        for method in [
            "vault_fs_read_range",
            "vault_fs_read",
            "vault_fs_list",
            "vault_fs_stat",
            "vault_fs_search",
            "vault_fs_problems",
            "vault_fs_preview_fits",
            "vault_fs_revision",
            "vault_fs_unclaimed_list",
            "vault_fs_os_path",
        ] {
            assert_eq!(
                heavy_lane(method, &empty),
                Some(HeavyLane::Read),
                "{method}"
            );
        }
        // A write runs to its end on stdin before the next request is read, so
        // a read sent after it sees it.
        for method in [
            "vault_fs_write",
            "vault_fs_write_range",
            "vault_fs_truncate",
            "vault_fs_create_file",
            "vault_fs_create_folder",
            "vault_fs_ensure_folder",
            "vault_fs_rename",
            "vault_fs_move",
            "vault_fs_unclaimed_put_back",
        ] {
            assert_eq!(heavy_lane(method, &empty), None, "{method}");
        }
        // Progress and stop answer at once, beside the job they name.
        assert_eq!(heavy_lane("job_status", &empty), None);
        assert_eq!(heavy_lane("job_stop", &empty), None);
        assert_eq!(heavy_lane("job_skip_backup", &empty), None);
        assert_eq!(heavy_lane("job_hurry", &empty), None);
        assert_ne!(
            heavy_lane("vault_close", &empty),
            heavy_lane("vault_import_7z", &empty)
        );
        assert!(is_heavy_method("vault_import_7z", &empty));
        assert!(is_heavy_method("vault_fs_import_os_file", &empty));
        assert!(is_heavy_method("vault_close", &empty));
        assert!(is_heavy_method("vault_delete", &empty));
        assert!(!is_heavy_method("vault_fs_write_range", &empty));
        assert!(!is_heavy_method("app_settings_save", &empty));
    }

    #[test]
    fn export_does_not_share_the_argon2_worker() {
        let store_zip = serde_json::json!({ "format": "store_zip" });
        let missing = serde_json::json!({});
        let seven_zip = serde_json::json!({ "format": "seven_zip" });
        for params in [&store_zip, &missing, &seven_zip] {
            assert!(!is_argon2_bound_method("vault_export", params));
            assert!(is_heavy_method("vault_export", params));
            assert_eq!(heavy_lane("vault_export", params), Some(HeavyLane::Pack));
        }
    }

    /// The Android module, whose `CoreLanes` picks each call's thread on a phone.
    const ANDROID_MODULE: &str = include_str!(
        "../../../apps/mobile/modules/upriv-core/android/src/main/java/expo/modules/uprivcore/UprivCoreModule.kt"
    );

    /// The lane of `CoreLanes` named `name`, as [`heavy_lane`] names it.
    fn phone_lane(name: &str) -> HeavyLane {
        match name {
            "argon2" => HeavyLane::Argon2,
            "lifecycle" => HeavyLane::Lifecycle,
            "keys" => HeavyLane::Keys,
            "delete" => HeavyLane::Delete,
            "blobsUpdate" => HeavyLane::BlobsUpdate,
            "pack" => HeavyLane::Pack,
            "importFiles" => HeavyLane::Import,
            "dataFolder" => HeavyLane::DataFolder,
            "folder" => HeavyLane::Folder,
            "read" => HeavyLane::Read,
            other => panic!("CoreLanes has no lane {other} the daemon knows"),
        }
    }

    /// Each method `CoreLanes.dispatcher` names, with the lane of its arm:
    /// the quoted names before each `->`, up to the `else` arm, which is the
    /// light lane.
    fn phone_lanes() -> std::collections::BTreeMap<String, HeavyLane> {
        let arms = ANDROID_MODULE
            .split_once("fun dispatcher(method: String)")
            .and_then(|(_, rest)| rest.split_once('{'))
            .and_then(|(_, rest)| rest.split_once("else -> light"))
            .expect("CoreLanes.dispatcher ends with its light lane")
            .0;
        let mut lanes = std::collections::BTreeMap::new();
        let mut names = Vec::new();
        let mut rest = arms;
        loop {
            let quote = rest.find('"');
            let Some(arrow) = rest.find("->") else {
                break;
            };
            if let Some(quote) = quote.filter(|quote| *quote < arrow) {
                let (name, after) = rest[quote + 1..]
                    .split_once('"')
                    .expect("a quoted method name ends");
                names.push(name.to_string());
                rest = after;
                continue;
            }
            let after = rest[arrow + 2..].trim_start();
            let end = after
                .find(|c: char| !c.is_ascii_alphanumeric())
                .unwrap_or(after.len());
            let lane = phone_lane(&after[..end]);
            assert!(!names.is_empty(), "an arm names no method");
            for name in names.drain(..) {
                assert!(lanes.insert(name.clone(), lane).is_none(), "{name} twice");
            }
            rest = &after[end..];
        }
        assert!(names.is_empty(), "names with no lane: {names:?}");
        lanes
    }

    /// Every method a phone can call runs on the lane the daemon gives it,
    /// and the phone's table names no method the core does not have.
    #[test]
    fn the_phone_runs_each_method_on_the_daemons_lane() {
        #[derive(Deserialize)]
        struct Methods {
            core: Vec<String>,
            #[serde(rename = "mobileOnly")]
            mobile_only: Vec<String>,
        }
        let methods: Methods = serde_json::from_str(include_str!(
            "../../../apps/shared/src/domain/core-rpc/tests/rpc-methods.json"
        ))
        .expect("rpc-methods.json");
        let callable: Vec<&String> = methods.core.iter().chain(&methods.mobile_only).collect();
        let phone = phone_lanes();
        for method in phone.keys() {
            assert!(callable.contains(&method), "{method} is no core method");
        }
        for method in callable {
            assert_eq!(
                phone.get(method).copied(),
                heavy_lane(method, &Value::Null),
                "{method}"
            );
        }

        // The copy of a phone's private data folder runs on the data folder
        // lane, chosen by the same parameter on both sides.
        let adopt = serde_json::json!({ "adoptPrivateRoot": true });
        assert_eq!(
            heavy_lane("data_folder_apply", &adopt),
            Some(HeavyLane::DataFolder)
        );
        for rule in [
            r#"DATA_FOLDER_APPLY = "data_folder_apply""#,
            r#"optBoolean("adoptPrivateRoot", false)"#,
            "method == DATA_FOLDER_APPLY && adoptsPrivateRoot(paramsJson)) dataFolder",
        ] {
            assert!(ANDROID_MODULE.contains(rule), "CoreLanes.laneFor: {rule}");
        }
    }
}
