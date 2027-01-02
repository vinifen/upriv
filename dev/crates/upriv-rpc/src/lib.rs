//! Shared RPC method handlers — keep in sync with `@upriv/shared`
//! `CORE_RPC_COMMANDS` and `MOBILE_ONLY_RPC_COMMANDS`. Electron main sends
//! `app_shutdown` before SIGTERM. Protocol error codes —
//! keep in sync with `@upriv/shared` `RPC_PROTOCOL_ERROR_CODES`.
//!
//! Desktop: `upriv-daemon` wraps this over stdio NDJSON.
//! Mobile: `upriv-ffi` exposes the same dispatch via UniFFI `invoke`.

// Protocol error codes — keep in sync with @upriv/shared `RPC_PROTOCOL_ERROR_CODES`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use upriv_core::host_fs::{path_text, HostFsQuery};
use upriv_core::logging::{
    clear_logging_session, data_folder_was_ready, delete_session_log_files, ensure_logging_session,
    list_session_log_files, log_app_started, log_data_folder_entered, log_data_folder_leaving_on,
    log_data_folder_ready, log_event, read_session_log_file, reset_data_folder_ready, LogLevel,
    Logger,
};
use upriv_core::{
    change_vault_kdf, change_vault_password, change_vault_storage, chosen_data_folder, close_state,
    close_vault, close_vault_auto, close_vault_now, create_vault_as_job,
    create_vault_group_with_sort, data_folder_lost, data_folder_quarantined_files,
    data_folder_size, delete_vault_group, finish_import_session, finish_password_change,
    hurry_close, known_vault_ids, list_vaults, load_app_settings, load_vault_groups,
    load_vault_settings, open_import_session, rebuild_vault, rename_vault,
    reorder_vault_group_vaults, reorder_vault_groups, resolve_data_folder,
    save_app_settings_session, suggested_data_folder, taken_names, update_blobs,
    update_vault_group, vault_disk_usage, vault_key_status, vault_list_item,
    vault_quarantined_files, vaults_lost_to_letters, AppSettings, CloseState, DataFolderContent,
    FolderWait, ImportEnd, InitialAppSettings, KdfCost, NameHolder, ResolveDataFolder,
    ResolveDataFolderOptions, TakenName, UpdateVaultGroupParams, VaultGroup, VaultListItem,
    VaultPlainFiles, VaultSettings, VaultStorage, VaultStorageMode, VaultWelcome,
};

mod data_folder_ops;
mod device_ops;
mod folder_ops;
mod job_ops;
mod lanes;
mod plain_ops;
mod secret;
mod vault_ops;

pub use lanes::{lane_of, Lane, SHUTDOWN_METHOD};
pub use plain_ops::vault_open_wait;
use secret::SecretString;
pub use vault_ops::{hurry_shutdown, ingest_content_fd, shutdown_is_now};

#[derive(Debug)]
pub struct RpcRequest {
    pub method: String,
    pub params: Value,
    /// [`upriv_core::give_ups`] when the app sent it: it may wait in its lane.
    pub sent: u64,
}

impl RpcRequest {
    /// A request sent now.
    pub fn new(method: impl Into<String>, params: Value) -> Self {
        Self {
            method: method.into(),
            params,
            sent: upriv_core::give_ups(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct RpcErrorBody {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct RpcResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcErrorBody>,
}

/// Wipe the whole allocation in bulk, including spare capacity. The generic
/// Vec implementation wipes elements one by one, costly for large RPC lines.
pub fn wipe_rpc_string(text: &mut String) {
    use zeroize::Zeroize;
    let mut bytes = std::mem::take(text).into_bytes();
    bytes.clear();
    bytes.spare_capacity_mut().zeroize();
}

/// Overwrite every JSON string leaf in `value` in place before it is dropped,
/// so responses that carry sensitive text (such as a generated password) do
/// not leave plaintext strings in freed heap memory.
pub fn zeroize_json_value(value: &mut Value) {
    match value {
        Value::String(text) => wipe_rpc_string(text),
        Value::Array(items) => {
            for item in items {
                zeroize_json_value(item);
            }
        }
        Value::Object(map) => {
            for item in map.values_mut() {
                zeroize_json_value(item);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

impl RpcResponse {
    /// Zeroize all JSON string leaves in `result` after serializing the wire
    /// payload, so generated passwords are not left behind in freed heap memory.
    pub fn zeroize_result(&mut self) {
        if let Some(value) = &mut self.result {
            zeroize_json_value(value);
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveParams {
    #[serde(default)]
    explicit_path: Option<String>,
    /// Debug-only alternate app home (`UPRIV_DEV` must be set); rejected otherwise.
    #[serde(default)]
    binary_dir: Option<String>,
    initial_settings: Option<InitialAppSettingsParams>,
}

/// `initialSettings`: what the person chose before there was a data folder. It
/// seeds a data folder's `app_settings.toml` only when that file is written
/// new: a data folder an apply makes, or one whose `app_settings.toml` is
/// missing. Settings that read are never rewritten from it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InitialAppSettingsParams {
    #[serde(default)]
    locale: Option<String>,
}

/// Run one call. A call of the light lane answers that its data folder does
/// not respond once the person gives that data folder up, whatever its drive
/// does. One that opens a data folder does not start when they did while it
/// waited.
pub fn handle_rpc(req: RpcRequest) -> RpcResponse {
    if lane_of(&req.method) != Lane::Light {
        return dispatch(req);
    }
    let answer = match req.method.as_str() {
        "data_folder_resolve" | "data_folder_apply" => {
            upriv_core::run_opening(req.sent, move || dispatch(req))
        }
        _ => upriv_core::run_call(move || dispatch(req)),
    };
    answer.unwrap_or_else(|| {
        map_core_err(upriv_core::UprivError::DataFolderUnavailable(
            upriv_core::folder_probe::FolderState::NotResponding,
        ))
    })
}

fn dispatch(req: RpcRequest) -> RpcResponse {
    match req.method.as_str() {
        "app_version" => ok(json!({
            "version": upriv_core::app_version(),
            "distribution": upriv_core::distribution_str(upriv_core::detect_app_distribution()),
        })),
        "app_shutdown" => vault_ops::app_shutdown(req.params),
        "device_info" => device_ops::info(),
        "device_rename" => device_ops::rename(req.params),
        "folder_path_preview" => device_ops::preview(req.params),
        "device_identity_set" => device_ops::identity_set(req.params),
        "device_trees" => folder_ops::device_trees_rpc(),
        "folder_session" => folder_ops::folder_session(req.params),
        "folder_status" => folder_ops::folder_status_rpc(req.params),
        "app_settings_get" => app_settings_get(),
        "app_settings_save" => app_settings_save(req.params),
        "data_folder_resolve" => data_folder_resolve(req.params),
        "data_folder_suggested_path" => data_folder_suggested_path(),
        "data_folder_list" => data_folder_ops::list(),
        "data_folder_apply" => data_folder_ops::apply(req.params),
        "data_folder_search" => data_folder_ops::search(req.params),
        "data_folder_returned" => data_folder_ops::returned(),
        "data_folder_give_up" => data_folder_ops::give_up(),
        "log_list" => log_list(),
        "log_get" => log_get(req.params),
        "log_delete" => log_delete(req.params),
        "log_event" => log_append_event(req.params),
        "vault_group_list" => vault_group_list(),
        "vault_group_create" => vault_group_create(req.params),
        "vault_group_update" => vault_group_update(req.params),
        "vault_group_delete" => vault_group_delete(req.params),
        "vault_group_set_collapsed" => vault_group_set_collapsed(req.params),
        "vault_group_reorder" => vault_group_reorder(req.params),
        "vault_group_reorder_vaults" => vault_group_reorder_vaults(req.params),
        "vault_list" => vault_list(),
        "vault_sessions_ended" => vault_sessions_ended(),
        "vault_create" => vault_create(req.params),
        "vault_open" => plain_ops::vault_open(req.params),
        "vault_unlocked_destination" => folder_ops::vault_unlocked_destination(req.params),
        "vault_plain_leftover" => plain_ops::vault_plain_leftover(req.params),
        "vault_plain_leftover_remove" => plain_ops::vault_plain_leftover_remove(req.params),
        "vault_plain_sync" => plain_ops::vault_plain_sync(req.params),
        "vault_plain_status" => plain_ops::vault_plain_status(req.params),
        "vault_plain_held_answer" => plain_ops::vault_plain_held_answer(req.params),
        "vault_plain_send" => plain_ops::vault_plain_send(req.params),
        "vault_plain_unsend" => plain_ops::vault_plain_unsend(req.params),
        "plain_record_forget" => folder_ops::plain_record_forget_rpc(req.params),
        "vault_unlocked_folder_attach" => folder_ops::vault_unlocked_folder_attach(req.params),
        "vault_unlocked_folder_info" => folder_ops::vault_unlocked_folder_info(req.params),
        "vault_close" => vault_close(req.params),
        "vault_change_password" => vault_change_password(req.params),
        "vault_change_password_finish" => vault_change_password_finish(req.params),
        "vault_change_kdf" => vault_change_kdf(req.params),
        "vault_change_storage" => vault_change_storage(req.params),
        "vault_blobs_update" => vault_blobs_update(req.params),
        "vault_rebuild" => vault_rebuild(req.params),
        "vault_close_phase" => vault_close_phase(req.params),
        "vault_close_hurry" => vault_close_hurry(req.params),
        "vault_export_capabilities" => vault_ops::vault_export_capabilities(req.params),
        "vault_settings_get" => vault_settings_get(req.params),
        "vault_disk_usage" => vault_disk_usage_rpc(req.params),
        "data_folder_size" => data_folder_size_rpc(),
        "quarantined_file_list" => quarantined_file_list(req.params),
        "vault_key_status" => vault_key_status_rpc(req.params),
        "vault_settings_save" => vault_settings_save(req.params),
        "vault_rename" => vault_rename(req.params),
        "vault_delete" => vault_ops::vault_delete(req.params),
        "vault_export" => vault_ops::vault_export(req.params),
        "vault_unfinished_sweep" => vault_ops::vault_unfinished_sweep(req.params),
        "vault_import_store" => vault_ops::vault_import_store(req.params),
        "vault_import_7z" => vault_ops::vault_import_7z(req.params),
        "vault_import_files_zip" => vault_ops::vault_import_files_zip(req.params),
        "vault_import_os_path" => vault_ops::vault_import_os_path(req.params),
        "vault_import_into" => vault_ops::vault_import_into(req.params),
        "import_room" => vault_ops::import_room_rpc(req.params),
        "vault_ingest_open" => vault_ingest_open(req.params),
        "vault_discard_import" => vault_ops::vault_discard_import(req.params),
        "external_overwrite" => job_ops::external_overwrite(req.params),
        "vault_import_probe" => vault_ops::vault_import_probe(req.params),
        "vault_fs_list" => vault_ops::vault_fs_list(req.params),
        "vault_fs_search" => vault_ops::vault_fs_search(req.params),
        "vault_fs_problems" => vault_ops::vault_fs_problems(req.params),
        "vault_fs_stat" => vault_ops::vault_fs_stat(req.params),
        "vault_fs_unclaimed_list" => vault_ops::vault_fs_unclaimed_list(req.params),
        "vault_fs_unclaimed_put_back" => vault_ops::vault_fs_unclaimed_put_back(req.params),
        "vault_fs_unclaimed_delete" => vault_ops::vault_fs_unclaimed_delete(req.params),
        "vault_fs_revision" => vault_ops::vault_fs_revision(req.params),
        "vault_fs_preview_fits" => vault_ops::vault_fs_preview_fits(req.params),
        "vault_fs_read" => vault_ops::vault_fs_read(req.params),
        "vault_fs_read_range" => vault_ops::vault_fs_read_range(req.params),
        "vault_fs_write" => vault_ops::vault_fs_write(req.params),
        "vault_fs_write_range" => vault_ops::vault_fs_write_range(req.params),
        "vault_fs_import_os_file" => vault_ops::vault_fs_import_os_file(req.params),
        "vault_fs_truncate" => vault_ops::vault_fs_truncate(req.params),
        "vault_fs_create_file" => vault_ops::vault_fs_create_file(req.params),
        "vault_fs_create_folder" => vault_ops::vault_fs_create_folder(req.params),
        "vault_fs_ensure_folder" => vault_ops::vault_fs_ensure_folder(req.params),
        "vault_fs_delete" => vault_ops::vault_fs_delete(req.params),
        "vault_fs_rename" => vault_ops::vault_fs_rename(req.params),
        "vault_fs_os_path" => vault_ops::vault_fs_os_path(req.params),
        "vault_fs_move" => vault_ops::vault_fs_move(req.params),
        "vault_fs_clipboard_write" => vault_ops::vault_fs_clipboard_write(req.params),
        "clipboard_write_sensitive" => vault_ops::clipboard_write_sensitive(req.params),
        "clipboard_check_expired" => vault_ops::clipboard_check_expired(),
        "password_generate" => vault_ops::password_generate(req.params),
        "backup_folders" => folder_ops::backup_folders(req.params),
        "backup_folder_in_use" => folder_ops::backup_folder_in_use(req.params),
        "backup_folder_list" => folder_ops::backup_folder_list(req.params),
        "backup_rename" => folder_ops::backup_rename(req.params),
        "backup_folder_forget" => folder_ops::backup_folder_forget(req.params),
        "backup_delete" => vault_ops::backup_delete(req.params),
        "backup_preview" => vault_ops::backup_preview(req.params),
        "backup_move" => vault_ops::backup_move(req.params),
        "backup_follow_rename" => vault_ops::backup_follow_rename(req.params),
        "backup_pin" => vault_ops::backup_pin(req.params),
        "backup_write" => vault_ops::backup_write(req.params),
        "backup_export" => vault_ops::backup_export(req.params),
        "data_folder_export" => data_folder_ops::export(req.params),
        "data_folder_delete_probe" => data_folder_ops::delete_probe(req.params),
        "data_folder_delete" => data_folder_ops::delete(req.params),
        "data_folder_backup_trees" => data_folder_ops::backup_trees(req.params),
        "job_status" => job_ops::status(req.params),
        "job_stop" => job_ops::stop(req.params),
        "job_skip_backup" => job_ops::skip_backup(req.params),
        "job_hurry" => job_ops::hurry(req.params),
        other => err("unknown_method", format!("unknown method: {other}")),
    }
}

/// UTF-8 strict path for JSON wire — never silent lossy conversion.
fn path_utf8(path: &Path) -> Result<String, RpcResponse> {
    path.to_str()
        .map(|_| path_text(path))
        .ok_or_else(|| err("invalid_path_encoding", "path is not valid UTF-8".into()))
}

fn data_folder_resolve(params: Value) -> RpcResponse {
    let parsed: ResolveParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let binary_dir = match (std::env::var_os("UPRIV_DEV").is_some(), parsed.binary_dir) {
        (_, None) => None,
        (true, Some(dir)) => {
            let trimmed = dir.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(PathBuf::from(trimmed))
            }
        }
        (false, Some(_)) => {
            return err(
                "invalid_request",
                "binaryDir is only allowed when UPRIV_DEV is set".into(),
            );
        }
    };
    let initial_settings = match initial_app_settings(parsed.initial_settings.as_ref()) {
        Ok(initial) => initial,
        Err(response) => return response,
    };
    let options = ResolveDataFolderOptions {
        initial_settings: Some(initial_settings),
        explicit: match parsed.explicit_path.filter(|s| !s.trim().is_empty()) {
            Some(path) => {
                let path = PathBuf::from(path);
                if let Err(response) = require_absolute_path(&path) {
                    return response;
                }
                Some(path)
            }
            None => None,
        },
        binary_dir,
    };
    match resolve_data_folder(options) {
        Ok(ResolveDataFolder::Found {
            root,
            source,
            place,
        }) => {
            let root_path = match path_utf8(root.root()) {
                Ok(p) => p,
                Err(response) => return response,
            };
            let source = source.as_str();
            let switch = place.as_ref().and_then(upriv_core::enter_choice);
            upriv_core::settings::enter_data_folder(&root, false);
            log_app_started("data_folder_resolve");
            log_data_folder_ready(source);
            // Probe can run more than once on Gate launch — keep at DEBUG.
            log_event(
                LogLevel::Debug,
                "data_folder_resolved",
                &[("status", "found"), ("source", source)],
            );
            ok(json!({
                "status": "found",
                "rootPath": root_path,
                "source": source,
                "choice": place.as_ref().map(|place| place.choice_name()),
                "switch": switch,
                "awaiting": upriv_core::waits_for_data_folder(),
                "fileNotices": file_notices(),
                "tooNew": too_new(Some(root.root())),
            }))
        }
        Ok(ResolveDataFolder::NeedsSetup { distribution }) => {
            let ended = leave_lost_data_folder();
            ok(json!({
                "status": "needs_setup",
                "distribution": upriv_core::distribution_str(distribution),
                "ended": ended,
                "fileNotices": file_notices(),
                "tooNew": too_new(None),
            }))
        }
        Ok(ResolveDataFolder::ChoiceFailed { place, reason }) => {
            let ended = leave_lost_data_folder();
            ok(json!({
                "status": "choice_failed",
                "choice": place.choice_name(),
                "reason": reason,
                "ended": ended,
                "fileNotices": file_notices(),
                "tooNew": too_new(None),
            }))
        }
        Err(error) => fail_loud_data_folder_resolve(error),
    }
}

/// What core did on its own to a file it could not read, since the last
/// answer that carried it: each notice is carried once.
fn file_notices() -> Value {
    json!(upriv_core::settings::file_notices::take_file_notices())
}

/// The files a newer Upriv wrote, as their last reads found them: those of
/// the data folder at `root`, and the data folder list. Every answer carries
/// the whole set.
fn too_new(root: Option<&Path>) -> Value {
    let list = upriv_core::app_home_dir()
        .ok()
        .map(|home| upriv_core::folder_list::data_folder::list_path(&home));
    json!(upriv_core::settings::too_new::too_new_files(
        root,
        list.as_deref()
    ))
}

/// No data folder is in use now (the first run, or a selection that does
/// not answer, also one lost while Upriv ran): drop the writer so it cannot
/// recreate `.upriv/logs`, and the next data folder logs `data_folder_ready`
/// again.
fn leave_no_data_folder() {
    clear_logging_session();
    reset_data_folder_ready();
}

/// The choice to open holds no data folder that answers: the one in use,
/// if any, is lost, and every vault still open in it ends. Returns the names
/// of the vaults that ended with it.
fn leave_lost_data_folder() -> Vec<String> {
    leave_no_data_folder();
    upriv_core::leave_lost_data_folder()
}

fn fail_loud_data_folder_resolve(error: upriv_core::UprivError) -> RpcResponse {
    if matches!(
        error,
        upriv_core::UprivError::DataFolderNotFound(_)
            | upriv_core::UprivError::DataFolderDeleting(_)
    ) {
        leave_no_data_folder();
    }
    map_core_err(error)
}

/// What a data folder's settings start with, when an apply makes it or a
/// resolve or an apply finds its `app_settings.toml` missing.
/// `initialSettings.locale` is required on every resolve and apply, checked before
/// anything is written, so those settings never start on the built-in
/// default locale.
fn initial_app_settings(
    params: Option<&InitialAppSettingsParams>,
) -> Result<InitialAppSettings, RpcResponse> {
    let locale = params
        .and_then(|params| params.locale.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match locale {
        Some(value) => Ok(InitialAppSettings {
            locale: Some(value.to_string()),
        }),
        None => Err(err(
            "invalid_request",
            "initialSettings.locale is required".into(),
        )),
    }
}

fn data_folder_suggested_path() -> RpcResponse {
    match suggested_data_folder() {
        Ok(path) => match path_utf8(&path) {
            Ok(path) => ok(json!({ "path": path })),
            Err(response) => response,
        },
        Err(error) => map_core_err(error),
    }
}

fn require_absolute_path(path: &Path) -> Result<(), RpcResponse> {
    if path.as_os_str().is_empty() {
        return Err(err("invalid_request", "path is required".into()));
    }
    if !path.is_absolute() {
        return Err(err(
            "invalid_request",
            "path must be absolute (relative paths and ~ are not supported)".into(),
        ));
    }
    Ok(())
}

fn app_settings_get() -> RpcResponse {
    match load_app_settings() {
        Ok(loaded) => {
            let root_path = match loaded.root_path {
                Some(ref p) => match path_utf8(p) {
                    Ok(s) => Some(s),
                    Err(response) => return response,
                },
                None => None,
            };
            // Logging session opens lazily on the first `log_event` (e.g. app_settings_saved).
            ok(json!({
                "settings": loaded.settings,
                "rootPath": root_path,
                "onDisk": loaded.on_disk,
                "devices": loaded.settings.devices,
                "activation":loaded.root_path.as_deref().and_then(upriv_core::vault::activation),
            }))
        }
        Err(error) => map_core_err(error),
    }
}

fn log_list() -> RpcResponse {
    match list_session_log_files() {
        Ok(files) => ok(json!({ "files": files })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogEventParams {
    event: String,
}

/// Allowlisted UI events. No vault id, display name, or paths.
fn log_append_event(params: Value) -> RpcResponse {
    let parsed: LogEventParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    match parsed.event.as_str() {
        "vault_hidden" => {
            log_event(LogLevel::Info, "vault_hidden", &[]);
            ok(json!(null))
        }
        "vault_group_hidden" => {
            log_event(LogLevel::Info, "vault_group_hidden", &[]);
            ok(json!(null))
        }
        "ui_crash" => {
            // No payload — do not attach component stacks or user paths.
            log_event(LogLevel::Error, "ui_crash", &[]);
            ok(json!(null))
        }
        "import_cache_wipe_failed" => {
            // No URI — picker cache path must not land in session logs.
            log_event(LogLevel::Warn, "import_cache_wipe_failed", &[]);
            ok(json!(null))
        }
        _ => err("invalid_request", "event is not allowed".into()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogFilenameParams {
    filename: String,
}

fn log_get(params: Value) -> RpcResponse {
    let parsed: LogFilenameParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let filename = parsed.filename.trim();
    if filename.is_empty() {
        return err("invalid_request", "filename is required".into());
    }
    match read_session_log_file(filename) {
        Ok(Some(file)) => ok(json!({ "file": file })),
        Ok(None) => ok(json!({ "file": Value::Null })),
        Err(error @ upriv_core::UprivError::LogFileTooLarge { .. }) => {
            err("log_file_too_large", error.to_string())
        }
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogDeleteParams {
    filenames: Vec<String>,
}

fn log_delete(params: Value) -> RpcResponse {
    let parsed: LogDeleteParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    match delete_session_log_files(&parsed.filenames) {
        Ok(()) => {
            let deleted_active = parsed
                .filenames
                .iter()
                .any(|name| name.starts_with("current-"));
            // Do not `log_event` after deleting the live `current-*` — that would
            // reopen the writer and recreate an empty active file immediately.
            if !deleted_active {
                let count = parsed.filenames.len().to_string();
                log_event(LogLevel::Info, "logs_deleted", &[("count", count.as_str())]);
            } else {
                eprintln!(
                    "[upriv-rpc] deleted {} log file(s) including active current-*",
                    parsed.filenames.len()
                );
            }
            ok(json!(null))
        }
        Err(upriv_core::UprivError::Io(error))
            if error.kind() == std::io::ErrorKind::InvalidInput =>
        {
            let touched_active = parsed
                .filenames
                .iter()
                .any(|name| name.starts_with("current-"));
            // Do not `log_event` after releasing `current-*` — that recreates the active file.
            if !touched_active {
                log_event(
                    LogLevel::Warn,
                    "logs_delete_failed",
                    &[("reason", "invalid_request")],
                );
            } else {
                eprintln!(
                    "[upriv-rpc] logs_delete_failed (invalid_request) after touching current-*"
                );
            }
            err("invalid_request", error.to_string())
        }
        Err(error @ upriv_core::UprivError::DataFolderNotFound(_)) => map_core_err(error),
        Err(error) => {
            let touched_active = parsed
                .filenames
                .iter()
                .any(|name| name.starts_with("current-"));
            if !touched_active {
                log_event(
                    LogLevel::Error,
                    "logs_delete_failed",
                    &[("reason", "io_error")],
                );
            } else {
                eprintln!("[upriv-rpc] logs_delete_failed (io_error) after touching current-*");
            }
            map_core_err(error)
        }
    }
}

/// Before the first data folder (never `data_folder_ready` this process, no
/// `.upriv` yet) → `Ok(None)`.
/// After a data folder was ready, finding none is mid-session integrity: the
/// data folder in use was lost (case B). Its selection stays, and the call
/// answers `data_folder_not_found`, so the Gate resolves again.
fn optional_data_folder() -> Result<Option<upriv_core::DataFolder>, RpcResponse> {
    match chosen_data_folder() {
        Ok(Some(root)) => Ok(Some(root)),
        Ok(None) if data_folder_was_ready() => Err(map_core_err(data_folder_lost())),
        Ok(None) => Ok(None),
        Err(error) => Err(map_core_err(error)),
    }
}

fn require_data_folder() -> Result<upriv_core::DataFolder, RpcResponse> {
    match optional_data_folder() {
        Ok(Some(root)) => Ok(root),
        Ok(None) => Err(err(
            "data_folder_not_found",
            "no data folder available".into(),
        )),
        Err(response) => Err(response),
    }
}

fn group_to_json(group: &VaultGroup) -> Value {
    json!({
        "id": group.id,
        "displayName": group.display_name,
        "order": group.order,
        "collapsed": group.collapsed,
        "hidden": group.hidden,
        "vaults": group.vaults,
        "vaultSort": group.vault_sort,
        "vaultSortDirection": group.vault_sort_direction,
    })
}

/// The groups as they read: what does not read is left out, and a file that
/// does not parse is quarantined and reads as no groups.
fn vault_group_list() -> RpcResponse {
    let root = match optional_data_folder() {
        Ok(Some(root)) => root,
        Ok(None) => return ok(json!({ "groups": [] })),
        Err(response) => return response,
    };
    let known = match known_vault_ids(&root) {
        Ok(ids) => ids,
        Err(error) => return map_core_err(error),
    };
    match load_vault_groups(&root, &known) {
        Ok(groups) => ok(json!({
            "groups": groups.iter().map(group_to_json).collect::<Vec<_>>(),
        })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupCreateParams {
    id: String,
    display_name: String,
    #[serde(default)]
    vaults: Option<Vec<String>>,
    #[serde(default)]
    vault_sort: Option<String>,
    #[serde(default)]
    vault_sort_direction: Option<String>,
    #[serde(default)]
    hidden: Option<bool>,
}

fn vault_group_create(params: Value) -> RpcResponse {
    let parsed: VaultGroupCreateParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let vaults = parsed.vaults.unwrap_or_default();
    match create_vault_group_with_sort(
        &root,
        &parsed.id,
        &parsed.display_name,
        &vaults,
        parsed.vault_sort.as_deref(),
        parsed.vault_sort_direction.as_deref(),
        parsed.hidden.unwrap_or(false),
    ) {
        Ok(created) => {
            log_event(
                LogLevel::Info,
                "vault_group_created",
                &[("id", created.group.id.as_str())],
            );
            if created.group.hidden {
                log_event(LogLevel::Info, "vault_group_hidden", &[]);
            }
            if created.sibling_vaults_moved {
                log_event(
                    LogLevel::Info,
                    "vault_group_vaults_moved",
                    &[("id", created.group.id.as_str())],
                );
            }
            ok(json!({ "group": group_to_json(&created.group) }))
        }
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupUpdateParams {
    id: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    collapsed: Option<bool>,
    #[serde(default)]
    order: Option<i64>,
    #[serde(default)]
    vaults: Option<Vec<String>>,
    #[serde(default)]
    vault_sort: Option<String>,
    #[serde(default)]
    vault_sort_direction: Option<String>,
    #[serde(default)]
    hidden: Option<bool>,
}

fn vault_group_update(params: Value) -> RpcResponse {
    let parsed: VaultGroupUpdateParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match update_vault_group(
        &root,
        &parsed.id,
        UpdateVaultGroupParams {
            display_name: parsed.display_name.as_deref(),
            collapsed: parsed.collapsed,
            order: parsed.order,
            vaults: parsed.vaults.as_deref(),
            vault_sort: parsed.vault_sort.as_deref(),
            vault_sort_direction: parsed.vault_sort_direction.as_deref(),
            hidden: parsed.hidden,
        },
    ) {
        Ok(updated) => {
            if updated.vaults_changed {
                log_event(
                    LogLevel::Info,
                    "vault_group_vaults_moved",
                    &[("id", updated.group.id.as_str())],
                );
            }
            if updated.hidden_became_true {
                log_event(LogLevel::Info, "vault_group_hidden", &[]);
            }
            let metadata_patched = parsed.display_name.is_some()
                || parsed.collapsed.is_some()
                || parsed.order.is_some()
                || parsed.vault_sort.is_some()
                || parsed.vault_sort_direction.is_some()
                || parsed.hidden.is_some();
            let is_pure_membership_move = updated.vaults_changed && !metadata_patched;
            if !is_pure_membership_move {
                log_event(
                    LogLevel::Info,
                    "vault_group_updated",
                    &[("id", updated.group.id.as_str())],
                );
            }
            ok(json!({ "group": group_to_json(&updated.group) }))
        }
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupIdParams {
    id: String,
}

fn vault_group_delete(params: Value) -> RpcResponse {
    let parsed: VaultGroupIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match delete_vault_group(&root, &parsed.id) {
        Ok(Some(_)) => {
            log_event(
                LogLevel::Info,
                "vault_group_deleted",
                &[("id", parsed.id.as_str())],
            );
            ok(json!(null))
        }
        Ok(None) => err(
            "vault_group_not_found",
            format!("group not found: {}", parsed.id),
        ),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupCollapsedParams {
    id: String,
    collapsed: bool,
}

fn vault_group_set_collapsed(params: Value) -> RpcResponse {
    let parsed: VaultGroupCollapsedParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match update_vault_group(
        &root,
        &parsed.id,
        UpdateVaultGroupParams {
            collapsed: Some(parsed.collapsed),
            ..Default::default()
        },
    ) {
        Ok(updated) => ok(json!({ "group": group_to_json(&updated.group) })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupOrderEntry {
    id: String,
    order: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupReorderParams {
    orders: Vec<VaultGroupOrderEntry>,
}

fn vault_group_reorder(params: Value) -> RpcResponse {
    let parsed: VaultGroupReorderParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let orders: Vec<(String, i64)> = parsed
        .orders
        .into_iter()
        .map(|entry| (entry.id, entry.order))
        .collect();
    match reorder_vault_groups(&root, &orders) {
        Ok(groups) => {
            log_event(LogLevel::Info, "vault_groups_reordered", &[]);
            ok(json!({
                "groups": groups.iter().map(group_to_json).collect::<Vec<_>>(),
            }))
        }
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultGroupReorderVaultsParams {
    id: String,
    #[serde(default)]
    vaults: Option<Vec<String>>,
}

fn vault_group_reorder_vaults(params: Value) -> RpcResponse {
    let parsed: VaultGroupReorderVaultsParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let vaults = parsed.vaults.unwrap_or_default();
    match reorder_vault_group_vaults(&root, &parsed.id, &vaults) {
        Ok(group) => {
            log_event(
                LogLevel::Info,
                "vault_group_vaults_reordered",
                &[("id", group.id.as_str())],
            );
            ok(json!({ "group": group_to_json(&group) }))
        }
        Err(error) => map_core_err(error),
    }
}

fn vault_list_item_json(item: &VaultListItem) -> Value {
    json!({
        "id": item.id,
        "displayName": item.display_name,
        "session": item.session,
        "uncleanClose": item.unclean_close,
        "storageMode": item.storage_mode.as_str(),
        "order": item.order,
        "hidden": item.hidden,
        "lastAccessedAt": item.last_accessed_at,
        "kdf": item.kdf,
        "keyCount": item.key_count,
        "passwordChange": item.password_change,
        "deleteUnfinished": item.delete_unfinished,
        "deleteMode": item.delete_mode.map(|mode| mode.as_str()),
        "importUnfinished": item.import_unfinished,
        "plainLeftover": item.plain_leftover,
        "plainRecords": item.plain_records,
        "plainRecordUnreadable": item.plain_record_unreadable,
        "outsideBackups": item.outside_backups,
        "overwrite": item.overwrite.as_str(),
        "activeJob": item.active_job,
        "tooNew": item.too_new.map(|file| file.as_str()),
    })
}

/// The vaults of the data folder in use, with `takenNames`: the names no new
/// vault takes beyond those of the vaults listed, and what holds each.
/// `lettersLost`: a vault of it cannot be listed, because its drive was
/// mounted without the letters of its name.
fn vault_list() -> RpcResponse {
    let root = match optional_data_folder() {
        Ok(Some(root)) => root,
        Ok(None) => {
            return ok(json!({
                "vaults": [],
                "takenNames": [],
                "lettersLost": false,
                "fileNotices": file_notices(),
                "tooNew": too_new(None),
            }));
        }
        Err(response) => return response,
    };
    let listed = list_vaults(&root).and_then(|items| {
        let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
        let taken = taken_names(&root, &ids)?;
        Ok((items, taken))
    });
    match listed {
        Ok((items, taken)) => ok(json!({
            "vaults": items.iter().map(vault_list_item_json).collect::<Vec<_>>(),
            "takenNames": taken.iter().map(taken_name_json).collect::<Vec<_>>(),
            "lettersLost": vaults_lost_to_letters(&root),
            "fileNotices": file_notices(),
            "tooNew": too_new(Some(root.root())),
        })),
        Err(error) => map_core_err(error),
    }
}

fn taken_name_json(taken: &TakenName) -> Value {
    match &taken.by {
        NameHolder::Vault { name } => {
            json!({ "id": taken.id, "reason": "vault", "vault": name })
        }
        NameHolder::BackupsFolder => json!({ "id": taken.id, "reason": "backups_folder" }),
        NameHolder::WaitingBackups { vault, folder, why } => {
            let (why, device) = match why {
                FolderWait::Away => ("away", None),
                FolderWait::NotRenamed => ("not_renamed", None),
                FolderWait::OtherDevice { id, system } => {
                    let device = json!({ "id": id, "system": system });
                    ("other_device", Some(device))
                }
            };
            json!({
                "id": taken.id,
                "reason": "waiting_backups",
                "vault": vault,
                "folder": folder,
                "why": why,
                "device": device,
            })
        }
    }
}

/// The open vaults core ended by itself since the last call, because their
/// drive went away, came back without something they had written, or gave its
/// place to another one. The screens ask while a vault is open. With the data
/// folder itself lost the answer is that failure: the Gate resolves again, and
/// the resolve names the vaults that ended.
fn vault_sessions_ended() -> RpcResponse {
    if let Err(response) = optional_data_folder() {
        return response;
    }
    let vaults = upriv_core::take_ended_vaults();
    ok(json!({ "vaults": vaults, "fileNotices": file_notices() }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultCreateParams {
    password: SecretString,
    /// The unlock effort the new store is sealed with. Every create sends it.
    kdf: KdfCost,
    settings: VaultSettings,
    #[serde(default)]
    welcome: Option<VaultWelcomeParams>,
    job: String,
    /// A phone import fills this vault next (`vault_ingest_*`); it keeps its
    /// `[importing]` mark until `vault_close` with `reason: "import"` (every
    /// file in) or `"import_stopped"` (the person stopped it with files in).
    /// `"import_failed"` seals what got in and keeps the mark, so the vault
    /// reads Import not finished.
    #[serde(default)]
    for_import: bool,
}

/// Localized `README.md` + the layout that opens it. Sent on scratch create and
/// on imports of ordinary files — never on a store `.zip` or a backup.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultWelcomeParams {
    readme: String,
    workspace: String,
}

impl VaultWelcomeParams {
    fn as_core(&self) -> VaultWelcome<'_> {
        VaultWelcome {
            readme: &self.readme,
            workspace: &self.workspace,
        }
    }
}

fn vault_create(params: Value) -> RpcResponse {
    let parsed: VaultCreateParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.password.is_empty() {
        return err("invalid_request", "password is required".into());
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let id = parsed.settings.vault.id.clone();
    match create_vault_as_job(
        &root,
        parsed.settings,
        parsed.password.as_bytes(),
        parsed.kdf,
        parsed.welcome.as_ref().map(VaultWelcomeParams::as_core),
        parsed.for_import,
        &parsed.job,
    ) {
        Ok(()) => match vault_list_item(&root, &id) {
            Ok(item) => ok(json!({ "vault": vault_list_item_json(&item) })),
            Err(error) => map_core_err(error),
        },
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultIdPasswordParams {
    id: String,
    #[serde(default)]
    password: Option<SecretString>,
}

/// Unlock for streaming an import. No desktop mount, so the file manager stays closed.
fn vault_ingest_open(params: Value) -> RpcResponse {
    let parsed: VaultIdPasswordParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let password = match parsed.password {
        Some(ref value) if !value.is_empty() => value.as_bytes(),
        _ => return err("invalid_request", "password is required".into()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match open_import_session(&root, parsed.id.trim(), password) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultChangePasswordParams {
    id: String,
    current_password: SecretString,
    new_password: SecretString,
    /// The **Back up first** switch.
    back_up_first: bool,
    job: String,
}

/// A new key for a closed vault, every file rewritten with it.
fn vault_change_password(params: Value) -> RpcResponse {
    let parsed: VaultChangePasswordParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match change_vault_password(
        &root,
        parsed.id.trim(),
        parsed.current_password.as_bytes(),
        parsed.new_password.as_bytes(),
        parsed.back_up_first,
        &parsed.job,
    ) {
        Ok(changed) => ok(json!(changed)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultChangePasswordFinishParams {
    id: String,
    password: SecretString,
    job: String,
}

/// Rewrite the files an unfinished password change left on earlier keys.
fn vault_change_password_finish(params: Value) -> RpcResponse {
    let parsed: VaultChangePasswordFinishParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match finish_password_change(
        &root,
        parsed.id.trim(),
        parsed.password.as_bytes(),
        &parsed.job,
    ) {
        Ok(finished) => ok(json!(finished)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultJobParams {
    id: String,
    job: String,
}

/// The pass after an open: every blob's key copy made the header's, when
/// one is behind, then every blob padded or not as the vault's Hide file
/// sizes says. Answers `{ keyCopies, sizes }`, each `done` at once when
/// nothing of it is due.
fn vault_blobs_update(params: Value) -> RpcResponse {
    let parsed: VaultJobParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match update_blobs(&root, parsed.id.trim(), &parsed.job) {
        Ok(state) => ok(json!(state)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultChangeKdfParams {
    id: String,
    current_password: SecretString,
    kdf: KdfCost,
    job: String,
}

fn vault_change_kdf(params: Value) -> RpcResponse {
    let parsed: VaultChangeKdfParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match change_vault_kdf(
        &root,
        parsed.id.trim(),
        parsed.current_password.as_bytes(),
        parsed.kdf,
        &parsed.job,
    ) {
        Ok(changed) => ok(json!(changed)),
        Err(error) => map_core_err(error),
    }
}

/// The two fields are read strictly here, unlike a stored value: a request
/// with a value Upriv does not know is refused, never read as encrypted.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultChangeStorageParams {
    id: String,
    password: SecretString,
    mode: VaultStorageMode,
    plain_files: VaultPlainFiles,
    job: String,
}

/// Seal a closed vault's storage value with its password, then copy it into
/// `vault_settings.toml`.
fn vault_change_storage(params: Value) -> RpcResponse {
    let parsed: VaultChangeStorageParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let storage = VaultStorage {
        mode: parsed.mode,
        plain_files: parsed.plain_files,
    };
    match change_vault_storage(
        &root,
        parsed.id.trim(),
        parsed.password.as_bytes(),
        storage,
        &parsed.job,
    ) {
        Ok(changed) => ok(json!(changed)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultRebuildParams {
    id: String,
    password: SecretString,
    job: String,
}

/// Rebuild a closed vault from its blobs: the header from their key copies,
/// the tree from their records and the backups.
fn vault_rebuild(params: Value) -> RpcResponse {
    let parsed: VaultRebuildParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match rebuild_vault(
        &root,
        parsed.id.trim(),
        parsed.password.as_bytes(),
        &parsed.job,
    ) {
        Ok(rebuilt) => ok(json!(rebuilt)),
        Err(error) => map_core_err(error),
    }
}

fn vault_close(params: Value) -> RpcResponse {
    let parsed: VaultCloseParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let id = parsed.id.trim();
    let closed = match parsed.reason.as_deref().unwrap_or("user") {
        "user" => close_vault(&root, id),
        "auto" => close_vault_auto(&root, id),
        "now" => close_vault_now(&root, id),
        // A phone import whose files are all in, that the person stopped, or
        // that failed after files got in: the files that got in stay, and a
        // failed one keeps the vault's `[importing]` mark.
        "import" => finish_import_session(&root, id, ImportEnd::Whole),
        "import_stopped" => finish_import_session(&root, id, ImportEnd::Stopped),
        "import_failed" => finish_import_session(&root, id, ImportEnd::Failed),
        other => {
            return err(
                "invalid_request",
                format!(
                    "vault_close reason must be user, auto, now, import, import_stopped, or import_failed, got {other}"
                ),
            );
        }
    };
    match closed {
        Ok(outcome) => ok(close_outcome_json(&outcome)),
        Err(error) => map_core_err(error),
    }
}

/// One line of an import's list: `path` and `reason`, and on a folder none of
/// whose files got in, how many it held (`files`).
pub(crate) fn import_line_json(item: &upriv_core::ImportBlockedItem) -> Value {
    let mut line = json!({ "path": item.path, "reason": item.reason.as_str() });
    if let Some(files) = item.files {
        line["files"] = json!(files);
    }
    line
}

/// The files a copy left out, as `{ count, items }`. The paths go to the
/// screen only; the log keeps the counts.
pub(crate) fn unreadable_json(unreadable: &upriv_core::ImportUnreadable) -> Value {
    json!({
        "count": unreadable.count,
        "items": unreadable.items.iter().map(import_line_json).collect::<Vec<_>>(),
    })
}

/// A close's outcome on the wire: `vault_close`'s answer, and the close in an
/// import into a closed vault's.
pub(crate) fn close_outcome_json(outcome: &upriv_core::CloseVaultOutcome) -> Value {
    json!({
        "backupFailed": outcome.backup_failed,
        "backupStopped": outcome.backup_stopped,
        "backupFailure": outcome.backup_failure,
        "backupSwitched": outcome.backup_switched,
        "backupReason": outcome.backup_reason,
        "backupFolder": outcome.backup_folder,
        "backupKept": outcome.backup_kept,
        "plain": outcome.plain,
        "outsideBackups": outcome.outside_backups,
        "persistenceSkipped": outcome.persistence_skipped,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultCloseParams {
    id: String,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultIdParams {
    id: String,
}

/// Where a vault's close stands: `state` is `open`, `closing`, or `closed`,
/// and `phase` (`flush`, `erase`, or `backup`) is the step of a running
/// close, `null` otherwise. In `backup`, `progress` is how far its zip got,
/// as `job_status` answers it; `null` otherwise. Light: it answers while the
/// close, or the quit, holds its lane.
fn vault_close_phase(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match close_state(&root, parsed.id.trim()) {
        Ok(state) => {
            let (phase, progress) = match state {
                CloseState::Closing(step) => (
                    Some(step.phase.as_str()),
                    step.backup.map(job_ops::running_status),
                ),
                CloseState::Open | CloseState::Closed => (None, None),
            };
            ok(json!({ "state": state.as_str(), "phase": phase, "progress": progress }))
        }
        Err(error) => map_core_err(error),
    }
}

/// Close now on a close that is already running. Light: it must answer while
/// that close holds its lane.
fn vault_close_hurry(params: Value) -> RpcResponse {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct HurryParams {
        id: String,
        #[serde(default)]
        backup_only: bool,
    }
    let parsed: HurryParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match hurry_close(&root, parsed.id.trim(), parsed.backup_only) {
        Ok(running) => ok(json!({ "running": running })),
        Err(error) => map_core_err(error),
    }
}

/// The bytes of every file in the data folder's `.upriv`, for App Info:
/// `{ bytes }`. A walk of every file, so it runs on the folder lane.
fn data_folder_size_rpc() -> RpcResponse {
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match data_folder_size(&root) {
        Ok(bytes) => ok(json!({ "bytes": bytes })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuarantinedFileListParams {
    #[serde(default)]
    vault_id: Option<String>,
}

/// The files Upriv renamed aside because they did not parse, for Info:
/// `{ names }`, those of the vault `vaultId`, or with none those of the data
/// folder and its list. A listing of folders, so it runs on the folder lane.
fn quarantined_file_list(params: Value) -> RpcResponse {
    let parsed: QuarantinedFileListParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let names = match parsed.vault_id {
        Some(id) => vault_quarantined_files(&root, id.trim()),
        None => data_folder_quarantined_files(&root, upriv_core::app_home_dir().ok().as_deref()),
    };
    match names {
        Ok(names) => ok(json!({ "names": names })),
        Err(error) => map_core_err(error),
    }
}

fn vault_disk_usage_rpc(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match vault_disk_usage(&root, parsed.id.trim()) {
        Ok(usage) => ok(json!({
            "storeBytes": usage.store_bytes,
            "unclaimedBytes": usage.unclaimed_bytes,
            "filesBytes": usage.files_bytes,
            "erasingItems": usage.erasing_items,
            "erasingBytes": usage.erasing_bytes,
        })),
        Err(error) => map_core_err(error),
    }
}

/// Where an open vault's keys stand, for Info: `{ open: false }` while it
/// has no open session.
fn vault_key_status_rpc(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match vault_key_status(&root, parsed.id.trim()) {
        Ok(Some(status)) => ok(json!({
            "open": true,
            "filesWaiting": status.files_waiting,
            "keyCopiesDue": status.key_copies_due,
            "keyCopiesUpdating": status.key_copies_updating,
        })),
        Ok(None) => ok(json!({ "open": false })),
        Err(error) => map_core_err(error),
    }
}

fn vault_settings_get(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let dir = match root.vault_dir(parsed.id.trim()) {
        Ok(dir) => dir,
        Err(error) => return map_core_err(error),
    };
    // `Path::is_dir` / `exists` look at the real filesystem. A storage-access
    // vault lives at the logical `/upriv-saf-root/...` path, so those checks
    // are false even when the vault is listed.
    if !dir.host_is_dir() {
        return map_core_err(upriv_core::UprivError::VaultNotFound(dir));
    }
    match load_vault_settings(&dir) {
        Ok(settings) => match serde_json::to_value(&settings) {
            Ok(settings) => ok(json!({ "settings": settings })),
            Err(error) => err("invalid_request", error.to_string()),
        },
        Err(upriv_core::UprivError::VaultSettingsInvalid { path, .. }) if !path.host_exists() => {
            map_core_err(upriv_core::UprivError::VaultNotFound(dir))
        }
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultSettingsSaveParams {
    id: String,
    /// The settings as the window holds them. Their folder lists are not
    /// read: `lists` carries what changed in them.
    settings: VaultSettings,
    #[serde(default)]
    lists: upriv_core::VaultListChanges,
}

fn vault_settings_save(params: Value) -> RpcResponse {
    let parsed: VaultSettingsSaveParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let id = parsed.id.trim();
    let dir = match root.vault_dir(id) {
        Ok(dir) => dir,
        Err(error) => return map_core_err(error),
    };
    if !dir.host_is_dir() {
        return map_core_err(upriv_core::UprivError::VaultNotFound(dir));
    }
    match upriv_core::save_vault_settings_checked(&root, id, &parsed.settings, &parsed.lists) {
        Ok(saved) => ok(json!({
            "id": id,
            "deviceRegistryPending": saved.device_registry_pending,
            "unchangedNames": saved.unchanged_names,
        })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultRenameParams {
    id: String,
    display_name: String,
}

fn vault_rename(params: Value) -> RpcResponse {
    let parsed: VaultRenameParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match rename_vault(&root, parsed.id.trim(), &parsed.display_name) {
        Ok(result) => ok(json!({
            "id": result.id,
            "previousId": result.previous_id,
            "displayName": result.display_name,
            "idChanged": result.id_changed,
            "backupsWaiting": result.backups_waiting,
        })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AppSettingsSaveParams {
    /// Nested `AppSettings` (snake_case sections: `ui`, `passwords`, `logging`, …). Its
    /// folder lists are not read: `lists` carries what changed in them.
    settings: AppSettings,
    #[serde(default)]
    lists: upriv_core::AppListChanges,
}

fn app_settings_save(params: Value) -> RpcResponse {
    let parsed: AppSettingsSaveParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let settings = parsed.settings;
    match save_app_settings_session(&settings, &parsed.lists) {
        Ok(saved) => {
            let wrote = saved.is_some();
            // Re-open the writer so `[logging]` changes apply at once.
            let _ = ensure_logging_session();
            log_event(
                LogLevel::Info,
                "app_settings_saved",
                &[
                    ("wrote", if wrote { "true" } else { "false" }),
                    ("locale", settings.ui.locale.as_str()),
                    ("theme", settings.ui.theme.as_str()),
                    (
                        "log_enabled",
                        if settings.logging.enabled {
                            "true"
                        } else {
                            "false"
                        },
                    ),
                    ("log_level", settings.logging.level.as_str()),
                ],
            );
            let saved = saved.unwrap_or_default();
            ok(json!({
                "wrote": wrote,
                "deviceRegistryPending": saved.device_registry_pending,
                "unchangedVaults": saved.unchanged_vaults,
                "unchangedNames": saved.unchanged_names,
            }))
        }
        Err(error) => {
            // Code only. The Display string of a settings error includes a path.
            log_event(LogLevel::Error, "app_settings_save_failed", &[]);
            map_core_err_response(error, false)
        }
    }
}

/// Disk fields for an RPC failure. The code only — never the Display string.
fn rpc_error_log_fields(code: &str) -> [(&str, &str); 1] {
    [("code", code)]
}

fn rpc_error_log_level(code: &str) -> LogLevel {
    match code {
        "data_folder_unrecognized"
        | "file_too_new"
        | "data_folder_switch_busy"
        | "wrong_password"
        | "password_outdated"
        | "password_change_interrupted"
        | "vault_unlock_blocked"
        | "password_unchanged"
        | "kdf_unchanged"
        | "storage_unchanged"
        | "key_not_reproducible"
        | "clipboard_unavailable"
        | "job_stopped"
        | "job_not_stoppable"
        | "import_blocked"
        | "import_unpacks_large"
        | "import_archive_invalid"
        | "vault_path_not_found"
        | "vault_path_exists"
        | "vault_drive_lost"
        | "disk_read_only"
        | "file_in_use" => LogLevel::Warn,
        _ => LogLevel::Error,
    }
}

fn current_root_path_for_log() -> Option<String> {
    let loaded = load_app_settings().ok()?;
    let root = loaded.root_path?;
    root.to_str().map(str::to_string)
}

fn root_paths_equal(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let pa = Path::new(a);
    let pb = Path::new(b);
    match (pa.canonicalize(), pb.canonicalize()) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn leave_then_reopen_logging(
    prev_logger: Option<&Logger>,
    from: Option<&str>,
    to: &str,
    source: &str,
) {
    if let (Some(logger), Some(from)) = (prev_logger, from) {
        if !root_paths_equal(from, to) {
            log_data_folder_leaving_on(logger, source);
        }
    }
    let _ = ensure_logging_session();
}

fn log_data_folder_applied(
    source: &str,
    created: bool,
    prior: DataFolderContent,
    root_path: &str,
    from_path: Option<&str>,
) {
    log_app_started("data_folder_apply");
    if from_path.is_some_and(|from| !root_paths_equal(from, root_path)) {
        // Entered writes on the new root (session already points there after setup).
        log_data_folder_entered(source);
    } else {
        log_data_folder_ready(source);
    }
    log_event(
        LogLevel::Info,
        "data_folder_applied",
        &[
            ("source", source),
            ("created", if created { "true" } else { "false" }),
            ("prior", prior.as_str()),
        ],
    );
}

fn map_core_err(error: upriv_core::UprivError) -> RpcResponse {
    map_core_err_response(error, true)
}

fn map_core_err_response(error: upriv_core::UprivError, emit_log: bool) -> RpcResponse {
    let (code, path) = match &error {
        upriv_core::UprivError::DataFolderNotFound(p) => {
            ("data_folder_not_found", Some(p.as_path()))
        }
        upriv_core::UprivError::DataFolderUnrecognized(p) => {
            ("data_folder_unrecognized", Some(p.as_path()))
        }
        upriv_core::UprivError::DataFolderDeleting(p) => {
            ("data_folder_deleting", Some(p.as_path()))
        }
        upriv_core::UprivError::DataFolderExplicit => ("data_folder_explicit", None),
        upriv_core::UprivError::DataFolderDeleteChanged => ("data_folder_delete_changed", None),
        upriv_core::UprivError::DataFolderDeleteBusy => ("data_folder_delete_busy", None),
        upriv_core::UprivError::DataFolderDeleteRefused { .. } => {
            ("data_folder_delete_refused", None)
        }
        upriv_core::UprivError::DataFolderDeleteIncomplete { .. } => {
            ("data_folder_delete_incomplete", None)
        }
        upriv_core::UprivError::FileTooNew { .. } => ("file_too_new", None),
        upriv_core::UprivError::DataFolderUnavailable(_) => ("data_folder_unavailable", None),
        upriv_core::UprivError::DataFolderSwitchBusy => ("data_folder_switch_busy", None),
        upriv_core::UprivError::VaultNotFound(p) => ("vault_not_found", Some(p.as_path())),
        upriv_core::UprivError::VaultSettingsInvalid { path, .. } => {
            ("vault_settings_invalid", Some(path.as_path()))
        }
        upriv_core::UprivError::VaultSettingsBusy { .. } => ("vault_settings_busy", None),
        upriv_core::UprivError::VaultGroupsInvalid { path, .. } => {
            ("vault_groups_invalid", Some(path.as_path()))
        }
        upriv_core::UprivError::VaultGroupNotFound(_) => ("vault_group_not_found", None),
        upriv_core::UprivError::VaultAlreadyExists(p) => {
            ("vault_already_exists", Some(p.as_path()))
        }
        upriv_core::UprivError::VaultNameTaken(_) => ("vault_name_taken", None),
        upriv_core::UprivError::VaultNameNotOnDrive => ("vault_name_not_on_drive", None),
        upriv_core::UprivError::WrongPassword => ("wrong_password", None),
        upriv_core::UprivError::VaultAlreadyOpen(_) => ("vault_already_open", None),
        upriv_core::UprivError::VaultNotOpen(_) => ("vault_not_open", None),
        upriv_core::UprivError::VaultUnlockBlocked { .. } => ("vault_unlock_blocked", None),
        upriv_core::UprivError::InsufficientRam { .. } => ("insufficient_ram", None),
        upriv_core::UprivError::KeyNotReproducible => ("key_not_reproducible", None),
        upriv_core::UprivError::InsufficientRamExport => ("insufficient_ram_export", None),
        upriv_core::UprivError::InsufficientRamImport { .. } => ("insufficient_ram_import", None),
        upriv_core::UprivError::VaultStoreInvalid { path, .. } => {
            ("vault_store_invalid", Some(path.as_path()))
        }
        upriv_core::UprivError::VaultSessionBroken => ("vault_session_broken", None),
        upriv_core::UprivError::VaultDriveLost => ("vault_drive_lost", None),
        upriv_core::UprivError::PlainDestinationInvalid { path, .. } => {
            ("plain_destination_invalid", Some(path.as_path()))
        }
        upriv_core::UprivError::PlainLeftover => ("plain_leftover", None),
        upriv_core::UprivError::PlainNamesUnsupported { .. } => ("plain_names_unsupported", None),
        upriv_core::UprivError::PlainSpaceShort { .. } => ("plain_space_short", None),
        upriv_core::UprivError::PlainFolderUnwritable { .. } => ("plain_folder_unwritable", None),
        upriv_core::UprivError::PlainFolderLost => ("plain_folder_lost", None),
        upriv_core::UprivError::UnlockedFolderUnset => ("unlocked_folder_unset", None),
        upriv_core::UprivError::UnlockedFolderUnavailable(p) => {
            ("unlocked_folder_unavailable", Some(p.as_path()))
        }
        upriv_core::UprivError::PlainFolderUnreachable { .. } => ("plain_folder_unreachable", None),
        upriv_core::UprivError::PlainRecordUnreadable(_) => ("plain_record_unreadable", None),
        upriv_core::UprivError::FolderListInvalid { .. } => ("folder_list_invalid", None),
        upriv_core::UprivError::FolderPathRefused { issue, .. } => (
            match issue {
                upriv_core::folder_list::PathIssue::Reserved => "folder_path_reserved",
                upriv_core::folder_list::PathIssue::Overlap => "folder_overlap",
                upriv_core::folder_list::PathIssue::InsideUprivFolder => {
                    "folder_inside_upriv_folder"
                }
                upriv_core::folder_list::PathIssue::Empty
                | upriv_core::folder_list::PathIssue::NotAbsolute => "folder_path_invalid",
            },
            None,
        ),
        upriv_core::UprivError::FolderPathDuplicate { .. } => ("folder_path_duplicate", None),
        upriv_core::UprivError::FolderInUse { .. } => ("folder_in_use", None),
        upriv_core::UprivError::MountDriverMissing => ("vault_mount_driver_missing", None),
        upriv_core::UprivError::MountUnsupported(p) => {
            ("vault_mount_unsupported", Some(p.as_path()))
        }
        upriv_core::UprivError::BackupUnavailable(_) => ("backup_unavailable", None),
        upriv_core::UprivError::BackupNameInvalid => ("backup_name_invalid", None),
        upriv_core::UprivError::BackupNameTooLong => ("backup_name_too_long", None),
        upriv_core::UprivError::LogFileTooLarge { path, .. } => {
            ("log_file_too_large", Some(path.as_path()))
        }
        upriv_core::UprivError::VaultPathNotFound(_) => ("vault_path_not_found", None),
        upriv_core::UprivError::VaultPathExists(_) => ("vault_path_exists", None),
        upriv_core::UprivError::VaultUnclaimedNotFound(_) => ("vault_unclaimed_not_found", None),
        upriv_core::UprivError::VaultUnclaimedInUse(_) => ("vault_unclaimed_in_use", None),
        upriv_core::UprivError::VaultFileTooLarge { path, .. } => {
            ("vault_file_too_large", Some(path.as_path()))
        }
        upriv_core::UprivError::VaultFileUnreadable { .. } => ("vault_file_unreadable", None),
        upriv_core::UprivError::VaultIndexUnreadable { .. } => ("vault_index_unreadable", None),
        upriv_core::UprivError::VaultRebuildNotNeeded => ("vault_rebuild_not_needed", None),
        upriv_core::UprivError::VaultHeaderUnreadable => ("vault_header_unreadable", None),
        upriv_core::UprivError::PasswordOutdated => ("password_outdated", None),
        upriv_core::UprivError::PasswordChangeInterrupted => ("password_change_interrupted", None),
        upriv_core::UprivError::PasswordChangeSpaceShort { .. } => {
            ("password_change_space_short", None)
        }
        upriv_core::UprivError::PasswordChangeFileUnread { .. } => {
            ("password_change_file_unread", None)
        }
        upriv_core::UprivError::VaultDeleting => ("vault_deleting", None),
        upriv_core::UprivError::VaultImportUnfinished => ("vault_import_unfinished", None),
        upriv_core::UprivError::VaultNotImporting => ("vault_not_importing", None),
        upriv_core::UprivError::VaultOpenElsewhere(p) => {
            ("vault_open_elsewhere", Some(p.as_path()))
        }
        upriv_core::UprivError::VaultMountFailed(_) => ("vault_mount_failed", None),
        upriv_core::UprivError::ImportArchiveNotFound(p) => {
            ("import_archive_not_found", Some(p.as_path()))
        }
        upriv_core::UprivError::ImportArchiveInvalid { .. } => ("import_archive_invalid", None),
        upriv_core::UprivError::ImportSourceUnreadable { path, .. } => {
            ("import_source_unreadable", Some(path.as_path()))
        }
        upriv_core::UprivError::ImportBlocked { .. } => ("import_blocked", None),
        upriv_core::UprivError::ImportSpaceShort { .. } => ("import_space_short", None),
        upriv_core::UprivError::ImportUnpacksLarge { .. } => ("import_unpacks_large", None),
        upriv_core::UprivError::ImportSourceGone => ("import_source_gone", None),
        upriv_core::UprivError::VaultMustBeClosed => ("vault_must_be_closed", None),
        upriv_core::UprivError::VaultBusy => ("vault_busy", None),
        upriv_core::UprivError::PasswordUnchanged => ("password_unchanged", None),
        upriv_core::UprivError::KdfUnchanged => ("kdf_unchanged", None),
        upriv_core::UprivError::StorageUnchanged => ("storage_unchanged", None),
        upriv_core::UprivError::ClipboardUnavailable => ("clipboard_unavailable", None),
        upriv_core::UprivError::JobStopped => ("job_stopped", None),
        upriv_core::UprivError::OverwriteChanged => ("overwrite_changed", None),
        upriv_core::UprivError::JobIdInvalid => ("invalid_request", None),
        upriv_core::UprivError::JobNotStoppable => ("job_not_stoppable", None),
        upriv_core::UprivError::DataFolderExportInvalidRecord => {
            ("data_folder_export_invalid_record", None)
        }
        upriv_core::UprivError::DataFolderExportBusy => ("data_folder_export_busy", None),
        upriv_core::UprivError::DataFolderExporting => ("data_folder_exporting", None),
        upriv_core::UprivError::BackupInUse => ("backup_in_use", None),
        upriv_core::UprivError::ExportSpaceShort => ("export_space_short", None),
        upriv_core::UprivError::ExportFileTooLarge => ("export_file_too_large", None),
        upriv_core::UprivError::PlainExportCleanupFailed => ("plain_export_cleanup_failed", None),
        upriv_core::UprivError::PlainExportRecoveryUnavailable => {
            ("plain_export_recovery_unavailable", None)
        }
        upriv_core::UprivError::AccountFolderUnknown => ("account_folder_unknown", None),
        upriv_core::UprivError::ExportDestinationReserved(p) => {
            ("export_destination_reserved", Some(p.as_path()))
        }
        upriv_core::UprivError::ExportFolderNotFound(p) => {
            ("export_folder_not_found", Some(p.as_path()))
        }
        upriv_core::UprivError::DataFolderExportNameInvalid => {
            ("data_folder_export_name_invalid", None)
        }
        upriv_core::UprivError::DataFolderExportNameTaken(p) => {
            ("data_folder_export_name_taken", Some(p.as_path()))
        }
        upriv_core::UprivError::DeviceUnknown => ("device_unknown", None),
        upriv_core::UprivError::VaultPlainElsewhere { .. } => ("vault_plain_elsewhere", None),
        upriv_core::UprivError::Io(io) if upriv_core::host_fs::is_unreachable(io) => {
            ("data_folder_unreachable", None)
        }
        // The disk refuses every write: only a copy on another disk helps.
        upriv_core::UprivError::Io(io) if io.kind() == std::io::ErrorKind::ReadOnlyFilesystem => {
            ("disk_read_only", None)
        }
        upriv_core::UprivError::FileInUse => ("file_in_use", None),
        upriv_core::UprivError::Io(io) if upriv_core::host_fs::is_held(io) => ("file_in_use", None),
        upriv_core::UprivError::Io(_) => ("io_error", None),
    };
    let message = error.to_string();
    if emit_log {
        // `message` stays on the RPC response for the person at the screen.
        // It must not be written under `.upriv/logs/`: Display text for
        // `VaultPathNotFound`, `VaultPathExists`, `VaultFileTooLarge`, and
        // some `VaultStoreInvalid` values is the logical path inside the vault.
        log_event(
            rpc_error_log_level(code),
            "rpc_error",
            &rpc_error_log_fields(code),
        );
    }
    let details = match &error {
        upriv_core::UprivError::VaultUnlockBlocked { retry_after_secs } => {
            Some(json!({ "retryAfterSecs": retry_after_secs }))
        }
        upriv_core::UprivError::VaultSettingsBusy { target } => Some(json!({ "target": target })),
        upriv_core::UprivError::FileTooNew {
            file,
            format_version,
        } => Some(json!({ "file": file.as_str(), "formatVersion": format_version })),
        upriv_core::UprivError::VaultFileTooLarge { size, max, .. } => {
            Some(json!({ "size": size, "max": max }))
        }
        upriv_core::UprivError::VaultFileUnreadable { problem, .. } => {
            Some(json!({ "problem": problem.as_str() }))
        }
        upriv_core::UprivError::VaultNameTaken(taken) => Some(taken_name_json(taken)),
        upriv_core::UprivError::PasswordChangeFileUnread { path } => Some(json!({ "path": path })),
        upriv_core::UprivError::PlainDestinationInvalid { reason, .. } => {
            let path = path.map(path_text).unwrap_or_default();
            Some(json!({ "path": path, "reason": reason.as_str() }))
        }
        upriv_core::UprivError::PlainNamesUnsupported { count, examples } => {
            Some(json!({ "count": count, "examples": examples }))
        }
        // The paths go to the screen only; `rpc_error` above logs the code.
        upriv_core::UprivError::ImportBlocked {
            count,
            items,
            whole,
        } => {
            let items: Vec<Value> = items.iter().map(import_line_json).collect();
            Some(json!({ "count": count, "items": items, "whole": whole }))
        }
        upriv_core::UprivError::ImportSourceUnreadable { path, reason } => Some(json!({
            "path": path_text(path),
            "reason": reason.as_str(),
        })),
        upriv_core::UprivError::PlainSpaceShort { needed, available }
        | upriv_core::UprivError::PasswordChangeSpaceShort { needed, available }
        | upriv_core::UprivError::ImportSpaceShort { needed, available } => {
            Some(json!({ "needed": needed, "available": available }))
        }
        upriv_core::UprivError::ImportUnpacksLarge {
            packed,
            bytes,
            files,
        } => Some(json!({ "packed": packed, "bytes": bytes, "files": files })),
        // `available` is null when the system reports no free RAM.
        upriv_core::UprivError::InsufficientRam { needed, available }
        | upriv_core::UprivError::InsufficientRamImport { needed, available } => {
            Some(json!({ "needed": needed, "available": available }))
        }
        upriv_core::UprivError::PlainFolderUnwritable { count } => Some(json!({ "count": count })),
        upriv_core::UprivError::VaultPlainElsewhere {
            device,
            system,
            path,
        }
        | upriv_core::UprivError::PlainFolderUnreachable {
            device,
            system,
            path,
            too_new: false,
        } => Some(json!({ "device": device, "system": system, "path": path })),
        upriv_core::UprivError::PlainFolderUnreachable {
            device,
            system,
            path,
            too_new: true,
        } => Some(json!({
            "device": device,
            "system": system,
            "path": path,
            "reason": "too_new",
        })),
        upriv_core::UprivError::FolderPathRefused { path, issue } => {
            Some(json!({ "path": path, "issue": issue.as_str() }))
        }
        upriv_core::UprivError::FolderPathDuplicate { path }
        | upriv_core::UprivError::FolderInUse { path } => Some(json!({ "path": path })),
        upriv_core::UprivError::BackupUnavailable(reason)
        | upriv_core::UprivError::DataFolderUnavailable(reason) => {
            Some(json!({ "reason": reason.as_str() }))
        }
        upriv_core::UprivError::DataFolderDeleteRefused { vault, reason } => {
            Some(json!({ "vault": vault, "reason": reason.as_str() }))
        }
        upriv_core::UprivError::DataFolderDeleteIncomplete { left } => {
            Some(json!({ "left": left }))
        }
        _ => path.map(|p| json!({ "path": path_text(p) })),
    };
    err_with_details(code, message, details)
}

fn ok(result: Value) -> RpcResponse {
    RpcResponse {
        ok: true,
        result: Some(result),
        error: None,
    }
}

fn err(code: &str, message: String) -> RpcResponse {
    err_with_details(code, message, None)
}

fn err_with_details(code: &str, message: String, details: Option<Value>) -> RpcResponse {
    RpcResponse {
        ok: false,
        result: None,
        error: Some(RpcErrorBody {
            code: code.to_string(),
            message,
            details,
        }),
    }
}

/// Pin `default_root` to one temporary app home for the whole test process.
/// `cargo test` runs inside `dev/`, where discovery would otherwise reach the
/// developer's own data folder. Call it before a test touches `upriv_core`.
#[cfg(test)]
pub(crate) fn isolate_app_home() {
    static APP_HOME: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
    APP_HOME.get_or_init(|| {
        let home = tempfile::tempdir().expect("test app home");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());
        home
    });
}

#[cfg(test)]
mod log_redaction_tests {
    use super::{rpc_error_log_fields, rpc_error_log_level};
    use upriv_core::logging::LogLevel;

    #[test]
    fn rpc_error_log_fields_carry_the_code_and_not_a_logical_path() {
        let canary = "CANARY-merger-filename.xlsx";
        let shown = upriv_core::UprivError::VaultPathNotFound(canary.into()).to_string();
        assert!(shown.contains(canary), "{shown}");
        let fields = rpc_error_log_fields("vault_path_not_found");
        assert_eq!(fields, [("code", "vault_path_not_found")]);
        let rendered = format!("{fields:?}");
        assert!(!rendered.contains(canary));
        assert!(!rendered.contains("message"));
        assert_eq!(rpc_error_log_level("vault_path_not_found"), LogLevel::Warn);
        assert_eq!(rpc_error_log_level("vault_path_exists"), LogLevel::Warn);
        assert_eq!(rpc_error_log_level("io_error"), LogLevel::Error);
    }
}

#[cfg(test)]
mod error_mapping_tests {
    use serde_json::{json, Value};
    use upriv_core::store::FileProblem;

    /// The system's own code for a write on a read-only disk: `EROFS`, or
    /// `ERROR_WRITE_PROTECT` on Windows.
    #[test]
    fn a_disk_that_refuses_writes_has_its_own_code_and_a_refused_file_does_not() {
        let read_only = if cfg!(windows) { 19 } else { 30 };
        let refused = if cfg!(windows) { 5 } else { 13 };
        for (os_code, wire) in [(read_only, "disk_read_only"), (refused, "io_error")] {
            let response = super::map_core_err_response(
                upriv_core::UprivError::Io(std::io::Error::from_raw_os_error(os_code)),
                false,
            );
            let error = response.error.unwrap();
            assert_eq!(error.code, wire, "os error {os_code}");
            assert_eq!(error.details, None);
        }
    }

    #[test]
    fn a_folder_inside_upriv_backups_has_its_own_code_and_names_the_path() {
        use upriv_core::folder_list::PathIssue;
        let path = "/mnt/usb/upriv-backups/notes";
        let refused = |issue| {
            let path = path.into();
            let error = upriv_core::UprivError::FolderPathRefused { path, issue };
            super::map_core_err_response(error, false).error.unwrap()
        };
        let own = refused(PathIssue::InsideUprivFolder);
        assert_eq!(own.code, "folder_inside_upriv_folder");
        let details = serde_json::json!({ "path": path, "issue": "inside_upriv_folder" });
        assert_eq!(own.details, Some(details));
        assert_eq!(refused(PathIssue::Overlap).code, "folder_overlap");
    }

    #[test]
    fn a_file_another_program_holds_has_its_own_code() {
        let code = |error| {
            super::map_core_err_response(error, false)
                .error
                .unwrap()
                .code
        };
        assert_eq!(code(upriv_core::UprivError::FileInUse), "file_in_use");
        // The two codes Windows gives an open of a file nobody else may touch.
        for os_code in [32, 33] {
            let held = std::io::Error::from_raw_os_error(os_code);
            let wire = if cfg!(windows) {
                "file_in_use"
            } else {
                "io_error"
            };
            assert_eq!(
                code(upriv_core::UprivError::Io(held)),
                wire,
                "os error {os_code}"
            );
        }
    }

    #[test]
    fn an_unreadable_file_carries_its_problem_and_no_path_in_details() {
        for (problem, wire) in [
            (FileProblem::Missing, "missing"),
            (FileProblem::Damaged, "damaged"),
            (FileProblem::DiskError, "disk_error"),
        ] {
            let response = super::map_core_err_response(
                upriv_core::UprivError::VaultFileUnreadable {
                    path: "docs/a.txt".into(),
                    problem,
                },
                false,
            );
            let error = response.error.unwrap();
            assert_eq!(error.code, "vault_file_unreadable");
            assert_eq!(error.details, Some(json!({ "problem": wire })));
        }
    }

    #[test]
    fn an_archive_an_import_cannot_use_has_its_own_code_and_no_details() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::ImportArchiveInvalid {
                detail: "Invalid checksum".into(),
            },
            false,
        );
        let error = response.error.unwrap();
        assert_eq!(error.code, "import_archive_invalid");
        assert_eq!(error.details, None);
    }

    #[test]
    fn a_blocked_import_names_its_items_in_details_and_logs_only_its_code() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::ImportBlocked {
                count: 700,
                items: vec![upriv_core::ImportBlockedItem {
                    path: "Work/db".into(),
                    reason: upriv_core::ImportBlockReason::Permission,
                    files: None,
                }],
                whole: false,
            },
            false,
        );
        let error = response.error.unwrap();
        assert_eq!(error.code, "import_blocked");
        assert_eq!(
            error.details,
            Some(json!({
                "count": 700,
                "items": [{ "path": "Work/db", "reason": "permission" }],
                "whole": false,
            }))
        );
        assert!(!error.message.contains("Work/db"));
        assert_eq!(
            super::rpc_error_log_fields("import_blocked"),
            [("code", "import_blocked")]
        );
    }

    #[test]
    fn a_folder_line_carries_its_file_count() {
        let unreadable = upriv_core::ImportUnreadable {
            count: 4,
            items: vec![
                upriv_core::ImportBlockedItem {
                    path: "Album/2019".into(),
                    reason: upriv_core::ImportBlockReason::Permission,
                    files: Some(3),
                },
                upriv_core::ImportBlockedItem {
                    path: "Album/a.txt".into(),
                    reason: upriv_core::ImportBlockReason::TooLarge,
                    files: None,
                },
            ],
        };
        assert_eq!(
            super::unreadable_json(&unreadable),
            json!({
                "count": 4,
                "items": [
                    { "path": "Album/2019", "reason": "permission", "files": 3 },
                    { "path": "Album/a.txt", "reason": "too_large" },
                ],
            })
        );
    }

    /// A refused name says what holds it, as an entry of `takenNames` does.
    #[test]
    fn a_taken_name_says_what_holds_it_in_details() {
        for (by, details) in [
            (
                upriv_core::NameHolder::Vault {
                    name: "Fotos".into(),
                },
                json!({ "id": "fotos", "reason": "vault", "vault": "Fotos" }),
            ),
            (
                upriv_core::NameHolder::BackupsFolder,
                json!({ "id": "fotos", "reason": "backups_folder" }),
            ),
            (
                upriv_core::NameHolder::WaitingBackups {
                    vault: "Viagem".into(),
                    folder: "/usb/upriv-backups/fotos".into(),
                    why: upriv_core::FolderWait::Away,
                },
                json!({
                    "id": "fotos",
                    "reason": "waiting_backups",
                    "vault": "Viagem",
                    "folder": "/usb/upriv-backups/fotos",
                    "why": "away",
                    "device": null,
                }),
            ),
            (
                upriv_core::NameHolder::WaitingBackups {
                    vault: "Viagem".into(),
                    folder: "E:\\upriv-backups\\fotos".into(),
                    why: upriv_core::FolderWait::OtherDevice {
                        id: "a1b2".into(),
                        system: upriv_core::DeviceSystem::Windows,
                    },
                },
                json!({
                    "id": "fotos",
                    "reason": "waiting_backups",
                    "vault": "Viagem",
                    "folder": "E:\\upriv-backups\\fotos",
                    "why": "other_device",
                    "device": { "id": "a1b2", "system": "windows" },
                }),
            ),
        ] {
            let id = "fotos".to_string();
            let taken = upriv_core::TakenName { id, by };
            let refused = upriv_core::UprivError::VaultNameTaken(Box::new(taken));
            let error = super::map_core_err_response(refused, false).error.unwrap();
            assert_eq!(error.code, "vault_name_taken");
            assert_eq!(error.details, Some(details));
        }
    }

    #[test]
    fn an_import_that_does_not_fit_says_how_much_it_needs() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::ImportSpaceShort {
                needed: 900,
                available: 100,
            },
            false,
        );
        let error = response.error.unwrap();
        assert_eq!(error.code, "import_space_short");
        assert_eq!(
            error.details,
            Some(json!({ "needed": 900, "available": 100 }))
        );
    }

    #[test]
    fn an_archive_that_unpacks_large_says_what_it_holds() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::ImportUnpacksLarge {
                packed: 42_000,
                bytes: 900_000_000_000,
                files: 7,
            },
            false,
        );
        let error = response.error.unwrap();
        assert_eq!(error.code, "import_unpacks_large");
        assert_eq!(
            error.details,
            Some(json!({ "packed": 42_000, "bytes": 900_000_000_000_u64, "files": 7 }))
        );
    }

    #[test]
    fn a_seven_zip_import_short_of_ram_says_how_much_it_needs() {
        for (available, shown) in [(Some(100), json!(100)), (None, Value::Null)] {
            let response = super::map_core_err_response(
                upriv_core::UprivError::InsufficientRamImport {
                    needed: 900,
                    available,
                },
                false,
            );
            let error = response.error.unwrap();
            assert_eq!(error.code, "insufficient_ram_import");
            assert_eq!(
                error.details,
                Some(json!({ "needed": 900, "available": shown }))
            );
        }
    }

    #[test]
    fn an_unreadable_import_source_says_why_in_details() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::ImportSourceUnreadable {
                path: "/home/a/db".into(),
                reason: upriv_core::ImportBlockReason::Permission,
            },
            false,
        );
        let error = response.error.unwrap();
        assert_eq!(error.code, "import_source_unreadable");
        assert_eq!(
            error.details,
            Some(json!({ "path": "/home/a/db", "reason": "permission" }))
        );
        assert_eq!(
            super::rpc_error_log_fields("import_source_unreadable"),
            [("code", "import_source_unreadable")]
        );
    }

    #[test]
    fn an_unclaimed_file_that_cannot_be_put_back_has_its_own_code() {
        let response = super::map_core_err_response(
            upriv_core::UprivError::VaultUnclaimedNotFound("x.blob".into()),
            false,
        );
        assert_eq!(response.error.unwrap().code, "vault_unclaimed_not_found");
        let response = super::map_core_err_response(
            upriv_core::UprivError::VaultUnclaimedInUse("x.blob".into()),
            false,
        );
        assert_eq!(response.error.unwrap().code, "vault_unclaimed_in_use");
    }

    #[test]
    fn a_new_vault_that_does_not_open_has_its_own_code() {
        let response =
            super::map_core_err_response(upriv_core::UprivError::KeyNotReproducible, false);
        assert_eq!(response.error.unwrap().code, "key_not_reproducible");
    }

    #[test]
    fn a_copy_has_its_own_code_and_its_text_is_never_answered() {
        let response =
            super::map_core_err_response(upriv_core::UprivError::ClipboardUnavailable, false);
        assert_eq!(response.error.unwrap().code, "clipboard_unavailable");
        crate::isolate_app_home();
        for params in [
            json!({ "id": "notes", "text": "copied-secret", "extra": true }),
            json!({ "id": "notes" }),
            json!({ "id": "notes", "text": "copied-secret" }),
        ] {
            let response =
                super::handle_rpc(super::RpcRequest::new("vault_fs_clipboard_write", params));
            let error = response.error.expect("refused");
            assert!(
                !error.message.contains("copied-secret"),
                "{}",
                error.message
            );
            assert!(!format!("{:?}", error.details).contains("copied-secret"));
        }
    }

    #[test]
    fn unclaimed_calls_need_names() {
        crate::isolate_app_home();
        for method in ["vault_fs_unclaimed_put_back", "vault_fs_unclaimed_delete"] {
            let response = super::handle_rpc(super::RpcRequest::new(
                method,
                json!({ "id": "notes", "names": [] }),
            ));
            assert_eq!(response.error.unwrap().code, "invalid_request", "{method}");
        }
    }
}

/// Registered methods match `rpc-methods.json` (`core`, `mobileOnly`, `desktopOnly`).
#[cfg(test)]
mod contract_tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    /// [`super::handle_rpc`] inside the test app home ([`crate::isolate_app_home`]).
    fn handle_rpc(req: RpcRequest) -> RpcResponse {
        crate::isolate_app_home();
        super::handle_rpc(req)
    }

    #[test]
    fn shutdown_is_now_only_for_the_close_now_flag() {
        assert!(shutdown_is_now(&json!({ "now": true })));
        assert!(!shutdown_is_now(&json!({ "now": false })));
        assert!(!shutdown_is_now(&json!({})));
        // Params it cannot read mean the full close.
        assert!(!shutdown_is_now(&json!({ "now": "yes" })));
        assert!(!shutdown_is_now(&json!({ "hurry": true })));
    }

    const REGISTERED_METHODS: &[&str] = &[
        "app_version",
        "app_shutdown",
        "device_info",
        "device_rename",
        "folder_path_preview",
        "device_identity_set",
        "device_trees",
        "folder_status",
        "folder_session",
        "app_settings_get",
        "app_settings_save",
        "data_folder_resolve",
        "data_folder_suggested_path",
        "data_folder_list",
        "data_folder_apply",
        "data_folder_search",
        "data_folder_returned",
        "data_folder_give_up",
        "log_list",
        "log_get",
        "log_delete",
        "log_event",
        "vault_group_list",
        "vault_group_create",
        "vault_group_update",
        "vault_group_delete",
        "vault_group_set_collapsed",
        "vault_group_reorder",
        "vault_group_reorder_vaults",
        "vault_list",
        "vault_sessions_ended",
        "vault_create",
        "vault_open",
        "vault_unlocked_destination",
        "vault_plain_leftover",
        "vault_plain_leftover_remove",
        "vault_plain_sync",
        "vault_plain_status",
        "vault_plain_held_answer",
        "vault_plain_send",
        "vault_plain_unsend",
        "plain_record_forget",
        "vault_unlocked_folder_attach",
        "vault_unlocked_folder_info",
        "vault_close",
        "vault_change_password",
        "vault_change_password_finish",
        "vault_change_kdf",
        "vault_change_storage",
        "vault_blobs_update",
        "vault_rebuild",
        "vault_close_phase",
        "vault_close_hurry",
        "vault_export_capabilities",
        "vault_settings_get",
        "vault_disk_usage",
        "data_folder_size",
        "quarantined_file_list",
        "vault_key_status",
        "vault_settings_save",
        "vault_rename",
        "vault_delete",
        "vault_export",
        "vault_unfinished_sweep",
        "vault_import_store",
        "vault_import_7z",
        "vault_import_files_zip",
        "vault_import_os_path",
        "vault_import_into",
        "import_room",
        "vault_ingest_open",
        "vault_discard_import",
        "external_overwrite",
        "vault_import_probe",
        "vault_fs_list",
        "vault_fs_search",
        "vault_fs_problems",
        "vault_fs_stat",
        "vault_fs_unclaimed_list",
        "vault_fs_unclaimed_put_back",
        "vault_fs_unclaimed_delete",
        "vault_fs_revision",
        "vault_fs_preview_fits",
        "vault_fs_read",
        "vault_fs_read_range",
        "vault_fs_write",
        "vault_fs_write_range",
        "vault_fs_import_os_file",
        "vault_fs_truncate",
        "vault_fs_create_file",
        "vault_fs_create_folder",
        "vault_fs_ensure_folder",
        "vault_fs_delete",
        "vault_fs_rename",
        "vault_fs_os_path",
        "vault_fs_move",
        "vault_fs_clipboard_write",
        "clipboard_write_sensitive",
        "clipboard_check_expired",
        "password_generate",
        "backup_folders",
        "backup_folder_in_use",
        "backup_folder_list",
        "backup_rename",
        "backup_folder_forget",
        "backup_delete",
        "backup_preview",
        "backup_move",
        "backup_follow_rename",
        "backup_pin",
        "backup_write",
        "backup_export",
        "data_folder_export",
        "data_folder_delete_probe",
        "data_folder_delete",
        "data_folder_backup_trees",
        "job_status",
        "job_stop",
        "job_skip_backup",
        "job_hurry",
    ];

    #[test]
    fn registered_methods_are_not_unknown() {
        for method in REGISTERED_METHODS {
            // It would end the calls of the tests beside this one. The daemon's tests make it.
            if *method == "data_folder_give_up" {
                continue;
            }
            let response = handle_rpc(RpcRequest::new(*method, json!({})));
            let code = response.error.as_ref().map(|e| e.code.as_str());
            assert_ne!(
                code,
                Some("unknown_method"),
                "{method} must be registered in handle_rpc"
            );
        }
    }

    fn call(method: &str, params: Value) -> RpcResponse {
        handle_rpc(RpcRequest::new(method, params))
    }

    fn error_code(response: &RpcResponse) -> Option<&str> {
        response.error.as_ref().map(|e| e.code.as_str())
    }

    fn vault_settings(id: &str, display_name: &str) -> upriv_core::VaultSettings {
        upriv_core::VaultSettings {
            vault: upriv_core::settings::VaultIdentitySection {
                id: id.into(),
                display_name: display_name.into(),
                order: 1,
                hidden: false,
            },
            storage: upriv_core::VaultStorage::default(),
            unlocked_folder: Default::default(),
            backup: Default::default(),
            security: Default::default(),
            auto_close: Default::default(),
            clipboard: Default::default(),
            file_manager: Default::default(),
            seven_zip: Default::default(),
            deleting: None,
            importing: None,
        }
    }

    /// Every import, and the probe before one, says so when nothing was
    /// chosen, before it looks for a data folder.
    #[test]
    fn an_import_needs_what_was_chosen() {
        let settings = json!(vault_settings("notes", "Notes"));
        let new_vault = json!({
            "settings": settings,
            "password": "pass-word-ok",
            "kdf": upriv_core::KdfCost::new(32, 1).unwrap(),
            "archivePath": "  ",
            "job": "rpc-import",
        });
        let import_into = |items: Value| {
            json!({
                "id": "notes",
                "password": "pass-word-ok",
                "items": items,
                "backup": false,
                "job": "rpc-import",
            })
        };
        for (method, params) in [
            (
                "vault_import_store",
                json!({ "settings": settings, "archivePath": "  ", "job": "rpc-import" }),
            ),
            ("vault_import_7z", new_vault.clone()),
            ("vault_import_files_zip", new_vault.clone()),
            ("vault_import_os_path", new_vault),
            ("vault_import_into", import_into(json!([]))),
            (
                "vault_import_into",
                import_into(json!([{ "path": "/media/usb/Album" }, { "path": "  " }])),
            ),
            (
                "vault_import_probe",
                json!({ "kind": "zip", "archivePath": "  " }),
            ),
        ] {
            let error = call(method, params).error.unwrap();
            assert_eq!(
                (error.code.as_str(), error.message.as_str()),
                ("invalid_request", "source path is required"),
                "{method}"
            );
        }
    }

    /// A probe names what was chosen, and one that can take long names its
    /// job.
    #[test]
    fn a_probe_names_a_kind_it_knows_and_its_job() {
        for params in [
            json!({ "archivePath": "/media/usb/Notes" }),
            json!({ "archivePath": "/media/usb/Notes", "kind": "store" }),
            json!({ "archivePath": "/media/usb/Notes.7z", "kind": "seven_zip" }),
            json!({ "archivePath": "/media/usb/Notes", "kind": "folder" }),
        ] {
            let response = call("vault_import_probe", params.clone());
            assert_eq!(error_code(&response), Some("invalid_request"), "{params}");
        }
    }

    /// Delete vault names a mode it knows; a backup delete names none, since
    /// core reads the vault's Overwriting setting.
    #[test]
    fn a_vault_delete_names_a_mode_it_knows_and_a_backup_delete_names_none() {
        for (method, params) in [
            (
                "vault_delete",
                json!({ "id": "notes", "job": "rpc-delete" }),
            ),
            (
                "vault_delete",
                json!({ "id": "notes", "mode": "shred", "job": "rpc-delete" }),
            ),
            (
                "backup_delete",
                json!({ "id": "notes", "keys": [], "mode": "keys", "job": "rpc-delete" }),
            ),
        ] {
            assert_eq!(
                error_code(&call(method, params)),
                Some("invalid_request"),
                "{method}"
            );
        }
    }

    /// A file manager import names the chosen item it came from by an
    /// absolute path: an empty or relative one would make every file that
    /// cannot be read read as the source gone.
    #[test]
    fn a_file_manager_import_names_its_source_by_an_absolute_path() {
        for source in ["", "  ", "relative/folder"] {
            let params = json!({
                "id": "notes",
                "parentPath": "/",
                "name": "a.txt",
                "osPath": "/tmp/a.txt",
                "sourceFolder": source,
                "job": "rpc-import",
            });
            assert_eq!(
                error_code(&call("vault_fs_import_os_file", params)),
                Some("invalid_request"),
                "{source:?}"
            );
        }
    }

    #[test]
    fn a_job_that_is_not_running_reports_so() {
        let status = call("job_status", json!({ "job": "rpc-never-started" }));
        assert_eq!(
            status.result,
            Some(json!({
                "running": false,
                "bytesDone": 0,
                "bytesTotal": 0,
                "stoppable": true,
                "step": null,
            }))
        );
        let stop = call(
            "job_stop",
            json!({ "job": "rpc-never-started", "by": "user" }),
        );
        assert_eq!(stop.result, Some(json!({ "stopping": false })));
        let by_auto_close = call(
            "job_stop",
            json!({ "job": "rpc-never-started-2", "by": "auto_close" }),
        );
        assert_eq!(by_auto_close.result, Some(json!({ "stopping": false })));
        let malformed = call("job_stop", json!({ "job": "a/b", "by": "user" }));
        assert_eq!(error_code(&malformed), Some("invalid_request"));
        let timeout = call(
            "job_stop",
            json!({ "job": "rpc-never-started", "by": "timeout" }),
        );
        assert_eq!(error_code(&timeout), Some("invalid_request"));
        // A stop names who asked for it.
        let unnamed = call("job_stop", json!({ "job": "rpc-never-started" }));
        assert_eq!(error_code(&unnamed), Some("invalid_request"));
        let unknown = call("job_stop", json!({ "job": "x", "by": "admin" }));
        assert_eq!(error_code(&unknown), Some("invalid_request"));
        // No backup runs for a job that never started: nothing to stop.
        let skip = call("job_skip_backup", json!({ "job": "rpc-never-started" }));
        assert_eq!(skip.result, Some(json!({ "stopping": false })));
        let malformed = call("job_skip_backup", json!({ "job": "a/b" }));
        assert_eq!(error_code(&malformed), Some("invalid_request"));
        // Delete now for a job that never started hurries nothing.
        let hurry = call("job_hurry", json!({ "job": "rpc-never-started" }));
        assert_eq!(hurry.result, Some(json!({ "hurried": false })));
        let malformed = call("job_hurry", json!({ "job": "a/b" }));
        assert_eq!(error_code(&malformed), Some("invalid_request"));
        for method in ["job_status", "job_stop", "job_skip_backup", "job_hurry"] {
            assert_eq!(
                error_code(&call(method, json!({}))),
                Some("invalid_request")
            );
        }
    }

    #[test]
    fn long_jobs_need_a_job_id() {
        for (method, params) in [
            (
                "vault_export",
                json!({ "id": "notes", "destPath": "/media/usb/Notes.zip" }),
            ),
            ("backup_write", json!({ "id": "notes" })),
            (
                "backup_export",
                json!({ "id": "notes", "keys": ["data/rotating/20260101000000-notes.zip"], "destDir": "/media/usb" }),
            ),
            ("vault_unlocked_folder_attach", json!({ "id": "notes" })),
            (
                "data_folder_export",
                json!({ "destDir": "/media/usb", "name": "copy" }),
            ),
            ("data_folder_delete", json!({ "mode": "keys" })),
            ("data_folder_search", json!({})),
        ] {
            assert_eq!(
                error_code(&call(method, params)),
                Some("invalid_request"),
                "{method}"
            );
        }
    }

    #[test]
    fn a_vault_export_needs_a_folder_to_write_into() {
        let response = call(
            "vault_export",
            json!({ "id": "notes", "job": "rpc-export" }),
        );
        assert_eq!(error_code(&response), Some("invalid_request"));
        for dest_dir in ["  ", "relative/folder"] {
            let refused = call(
                "vault_export",
                json!({ "id": "notes", "destDir": dest_dir, "job": "rpc-export" }),
            );
            assert_eq!(error_code(&refused), Some("invalid_request"), "{dest_dir}");
        }
    }

    #[test]
    fn a_plain_text_export_needs_a_folder_and_a_job_like_the_others() {
        let no_job = call(
            "vault_export",
            json!({ "id": "notes", "format": "plain_zip", "destDir": "/media/usb" }),
        );
        assert_eq!(error_code(&no_job), Some("invalid_request"));
        let relative = call(
            "vault_export",
            json!({
                "id": "notes",
                "format": "plain_zip",
                "destDir": "relative/folder",
                "job": "rpc-export",
                "includeWorkspace": true,
                "includeSettings": false,
            }),
        );
        assert_eq!(error_code(&relative), Some("invalid_request"));
    }

    #[test]
    fn a_seven_zip_export_takes_a_password_or_says_it_has_none() {
        let export = |fields: serde_json::Value| {
            let mut params = json!({
                "id": "no-such-vault",
                "format": "seven_zip",
                "password": "pass-word-ok",
                "destDir": std::env::temp_dir(),
                "job": "rpc-seven-zip-protection",
            });
            for (key, value) in fields.as_object().unwrap() {
                params[key] = value.clone();
            }
            call("vault_export", params)
        };
        for refused in [
            json!({}),
            json!({ "archivePassword": "" }),
            json!({ "archiveUnencrypted": false }),
            json!({ "archivePassword": "archive-pw-ok", "archiveUnencrypted": true }),
            json!({ "archivePassword": "", "archiveUnencrypted": true }),
        ] {
            let response = export(refused.clone());
            assert_eq!(error_code(&response), Some("invalid_request"), "{refused}");
        }
        // One of the two goes on to look for the vault.
        for taken in [
            json!({ "archivePassword": "archive-pw-ok" }),
            json!({ "archiveUnencrypted": true }),
        ] {
            let response = export(taken.clone());
            assert!(!response.ok, "{taken}");
            assert_ne!(error_code(&response), Some("invalid_request"), "{taken}");
        }
    }

    #[test]
    fn typo_method_is_unknown() {
        let response = handle_rpc(RpcRequest::new("data_folder_clear_alias", json!({})));
        assert_eq!(
            response.error.as_ref().map(|e| e.code.as_str()),
            Some("unknown_method")
        );
    }

    #[test]
    fn data_folder_export_needs_a_zip_name() {
        let dest = std::env::temp_dir();
        let response = handle_rpc(RpcRequest::new(
            "data_folder_export",
            json!({ "destDir": dest.to_str().expect("utf-8 temp dir") }),
        ));
        assert_eq!(
            response.error.as_ref().map(|e| e.code.as_str()),
            Some("invalid_request")
        );
    }

    #[test]
    fn registered_methods_match_shared_contract() {
        #[derive(Deserialize)]
        struct RpcMethodContract {
            core: Vec<String>,
            #[serde(rename = "mobileOnly")]
            mobile_only: Vec<String>,
            #[serde(rename = "desktopOnly")]
            desktop_only: Vec<String>,
        }
        let contract: RpcMethodContract = serde_json::from_str(include_str!(
            "../../../apps/shared/src/domain/core-rpc/tests/rpc-methods.json"
        ))
        .expect("rpc-methods.json");
        let mut expected = contract.core;
        expected.extend(contract.mobile_only);
        expected.extend(contract.desktop_only);
        expected.sort();
        let mut registered: Vec<String> = REGISTERED_METHODS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        registered.sort();
        assert_eq!(registered, expected);
    }

    #[test]
    fn log_event_vault_hidden_has_no_name_fields() {
        let ok_response = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "vault_hidden" }),
        ));
        assert!(ok_response.ok, "{ok_response:?}");

        let other = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "app_started" }),
        ));
        assert_eq!(
            other.error.as_ref().map(|e| e.code.as_str()),
            Some("invalid_request")
        );

        let crash = handle_rpc(RpcRequest::new("log_event", json!({ "event": "ui_crash" })));
        assert!(crash.ok, "{crash:?}");

        let group_hidden = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "vault_group_hidden" }),
        ));
        assert!(group_hidden.ok, "{group_hidden:?}");

        let wipe_failed = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "import_cache_wipe_failed" }),
        ));
        assert!(wipe_failed.ok, "{wipe_failed:?}");

        let wipe_with_path = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "import_cache_wipe_failed", "path": "/tmp/x" }),
        ));
        assert_eq!(
            wipe_with_path.error.as_ref().map(|e| e.code.as_str()),
            Some("invalid_request")
        );

        let with_name = handle_rpc(RpcRequest::new(
            "log_event",
            json!({ "event": "vault_hidden", "name": "Secret" }),
        ));
        assert_eq!(
            with_name.error.as_ref().map(|e| e.code.as_str()),
            Some("invalid_request")
        );
    }

    fn initial_params(locale: Option<&str>) -> InitialAppSettingsParams {
        InitialAppSettingsParams {
            locale: locale.map(|s| s.to_string()),
        }
    }

    #[test]
    fn the_initial_settings_need_a_locale() {
        assert!(initial_app_settings(None).is_err());
        assert!(initial_app_settings(Some(&initial_params(None))).is_err());
        assert!(initial_app_settings(Some(&initial_params(Some("")))).is_err());
        assert!(initial_app_settings(Some(&initial_params(Some("   ")))).is_err());
        assert_eq!(
            initial_app_settings(Some(&initial_params(Some("  es  "))))
                .unwrap()
                .locale
                .as_deref(),
            Some("es")
        );
    }

    #[test]
    fn data_folder_apply_needs_a_locale() {
        let no_locale = call("data_folder_apply", json!({}));
        assert_eq!(error_code(&no_locale), Some("invalid_request"));
    }

    #[test]
    fn the_resolve_needs_a_locale() {
        let no_locale = call("data_folder_resolve", json!({}));
        assert_eq!(error_code(&no_locale), Some("invalid_request"));
    }

    #[test]
    fn forget_takes_a_token_or_the_unreadable_records_never_both() {
        for params in [
            json!({ "id": "notes" }),
            json!({ "id": "notes", "token": "t1", "unreadable": true }),
        ] {
            let answer = call("plain_record_forget", params.clone());
            assert_eq!(error_code(&answer), Some("invalid_request"), "{params}");
        }
    }

    #[test]
    fn the_data_folder_list_answers_with_defaults_folder() {
        let listed = call("data_folder_list", json!({}));
        let result = listed.result.expect("result");
        assert!(result["defaultFolder"].is_string(), "{result}");
        assert!(result["list"].is_object(), "{result}");
    }

    #[test]
    fn a_data_folder_row_status_needs_no_data_folder_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let status = call(
            "folder_status",
            json!({ "list": "data_folder", "path": dir.path().to_str().unwrap() }),
        );
        let result = status.result.expect("result");
        assert_eq!(result["state"], "ok");
        assert_eq!(result["content"], "empty");
        let refused = call(
            "folder_status",
            json!({ "list": "data_folder", "path": "relative" }),
        );
        assert_eq!(refused.result.expect("result")["state"], "refused");
        let no_path = call("folder_status", json!({ "list": "backup_folder" }));
        assert_eq!(error_code(&no_path), Some("invalid_request"));
    }

    #[test]
    fn data_folder_apply_refuses_while_vault_session_open() {
        crate::isolate_app_home();
        let dir = tempfile::tempdir().unwrap();
        upriv_core::initialize_data_folder(dir.path()).unwrap();
        let root = upriv_core::DataFolder::discover(dir.path()).unwrap();
        upriv_core::create_vault(
            &root,
            vault_settings("busy-root", "Busy Root"),
            b"pass-word-ok",
            upriv_core::KdfCost::new(32, 1).unwrap(),
        )
        .expect("create");
        upriv_core::open_vault(&root, "busy-root", b"pass-word-ok").expect("open");

        let blocked = call(
            "data_folder_apply",
            json!({ "initialSettings": { "locale": "en" } }),
        );
        assert_eq!(
            error_code(&blocked),
            Some("data_folder_switch_busy"),
            "{blocked:?}"
        );

        upriv_core::close_vault(&root, "busy-root").expect("close");
        // The list is left alone: the app home is shared by every test here.
        let after = call(
            "data_folder_apply",
            json!({ "initialSettings": { "locale": "en" } }),
        );
        assert_ne!(
            after.error.as_ref().map(|e| e.code.as_str()),
            Some("data_folder_switch_busy"),
            "idle setup must not return data_folder_switch_busy: {after:?}"
        );
    }

    #[test]
    fn password_generate_returns_requested_or_default_length() {
        let default_res = call("password_generate", json!({}));
        assert!(default_res.ok, "{default_res:?}");
        let pw = default_res.result.unwrap()["password"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(pw.len(), upriv_core::VAULT_PASSWORD_LENGTH);

        let seven_zip = call(
            "password_generate",
            json!({ "length": upriv_core::SEVEN_ZIP_PASSWORD_LENGTH }),
        );
        assert!(seven_zip.ok, "{seven_zip:?}");
        let sz_pw = seven_zip.result.unwrap()["password"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(sz_pw.len(), upriv_core::SEVEN_ZIP_PASSWORD_LENGTH);

        let too_short = call("password_generate", json!({ "length": 4 }));
        assert_eq!(error_code(&too_short), Some("invalid_request"));
    }

    #[test]
    fn clipboard_sensitive_and_check_expired_rpcs_answer() {
        // Without a platform bridge registered, sensitive copy reports unavailable.
        let write = call("clipboard_write_sensitive", json!({ "text": "secret" }));
        assert_eq!(error_code(&write), Some("clipboard_unavailable"));

        let check = call("clipboard_check_expired", json!({}));
        assert!(check.ok, "{check:?}");
        assert_eq!(check.result.unwrap()["cleared"], json!(false));
    }
}
