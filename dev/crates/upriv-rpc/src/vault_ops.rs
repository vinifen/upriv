//! Vault file / backup / delete / import RPC handlers.

use std::path::Path;

use serde::Deserialize;
use serde_json::{json, Value};
use upriv_core::host_fs::{path_text, HostFsQuery};
use upriv_core::settings::vault_settings::VaultDeletingSection;
use upriv_core::{
    abort_import_vault, backup_listing, close_all_vaults, close_all_vaults_now, delete_backups,
    delete_vault, export_backups, export_logical_seven_zip, export_plain_zip, export_store_zip,
    fs_create_file, fs_create_folder, fs_delete, fs_ensure_folder, fs_import_from_os_path, fs_list,
    fs_move, fs_os_path, fs_preview_fits, fs_problems, fs_read_file, fs_read_range, fs_rename,
    fs_search, fs_stat, fs_tree_revision, fs_truncate, fs_unclaimed_delete, fs_unclaimed_list,
    fs_unclaimed_put_back, fs_write_file, import_into_vault, import_logical_files_zip_path,
    import_logical_os_path, import_logical_seven_zip_path, import_room, import_store,
    probe_import_folder, probe_import_zip, probe_logical_seven_zip_path, save_backup,
    save_backup_now, seven_zip_export_available, sweep_unfinished, vault_list_item, ArchiveAnswers,
    BlockedItems, ChosenItem, DataFolder, DeleteMode, ExportInclude, FsDeleted, ImportExtras,
    ImportNote, ImportProbe, ImportedVault, KdfCost, OsFolder, PreviewKind, StoreExportInclude,
    UprivError, VaultSettings,
};

use super::secret::{secret_bytes, SecretString};
use super::{
    err, map_core_err, ok, optional_data_folder, path_utf8, require_data_folder, RpcResponse,
};
#[cfg(unix)]
use upriv_core::ingest_import_file;

// Use zeroize's bulk slice wipe for large file transfers. Keep partial
// decodes covered on malformed input, including early returns from the RPC.
#[derive(Deserialize)]
#[serde(try_from = "String")]
struct FileBuffer(Vec<u8>);

impl TryFrom<String> for FileBuffer {
    type Error = String;

    fn try_from(mut encoded: String) -> Result<Self, Self::Error> {
        use base64::Engine;
        let mut bytes = Self(Vec::new());
        let result =
            base64::engine::general_purpose::STANDARD.decode_vec(encoded.trim(), &mut bytes.0);
        super::wipe_rpc_string(&mut encoded);
        result.map_err(|error| format!("invalid base64: {error}"))?;
        Ok(bytes)
    }
}

impl Drop for FileBuffer {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.0.clear();
        self.0.spare_capacity_mut().zeroize();
    }
}

fn file_response(bytes: Vec<u8>) -> RpcResponse {
    use base64::Engine;
    let bytes = FileBuffer(bytes);
    let mut result = json!({"size": bytes.0.len() as u64});
    // Move the encoding into the response so only the RPC owns it.
    result["contentB64"] =
        Value::String(base64::engine::general_purpose::STANDARD.encode(&bytes.0));
    ok(result)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultIdParams {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsPathsParams {
    id: String,
    paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsSearchParams {
    id: String,
    query: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsPathParams {
    id: String,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsPreviewParams {
    id: String,
    path: String,
    kind: PreviewKind,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsWriteParams {
    id: String,
    path: String,
    #[serde(rename = "contentB64")]
    content: FileBuffer,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsRangeParams {
    id: String,
    path: String,
    offset: u64,
    #[serde(default)]
    len: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsWriteRangeParams {
    id: String,
    path: String,
    offset: u64,
    #[serde(rename = "contentB64")]
    content: FileBuffer,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsTruncateParams {
    id: String,
    path: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsCreateParams {
    id: String,
    parent_path: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsImportOsFileParams {
    id: String,
    parent_path: String,
    name: String,
    os_path: String,
    /// The chosen item the file came from (the dropped or picked folder, or
    /// the folder a chosen file sits in), an absolute path: when the file
    /// cannot be read and this item no longer answers either, the batch's
    /// source is gone (`import_source_gone`).
    source_folder: String,
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsRenameParams {
    id: String,
    path: String,
    new_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsMoveParams {
    id: String,
    /// One or more files and folders, moved in one seal.
    from_paths: Vec<String>,
    to_folder_path: String,
}

/// A copy made in an open vault's file manager. The text is wiped once it
/// is on the clipboard, and never reaches a log or an error.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsClipboardParams {
    id: String,
    text: SecretString,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClipboardWriteSensitiveParams {
    text: SecretString,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PasswordGenerateParams {
    #[serde(default)]
    length: Option<usize>,
}

/// A delete of files and folders, in one seal. The file manager names it
/// with `job`, so `job_stop` stops its overwrite; a delete with none (a
/// phone dropping a file its import could not finish) runs with no job.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultFsDeleteParams {
    id: String,
    paths: Vec<String>,
    #[serde(default)]
    job: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultUnclaimedParams {
    id: String,
    /// Unclaimed blob names, as `vault_fs_unclaimed_list` lists them.
    names: Vec<String>,
}

/// Unclaimed data deleted for good, as the job `job` when the file manager
/// names one ([`VaultFsDeleteParams`]).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultUnclaimedDeleteParams {
    id: String,
    /// Unclaimed blob names, as `vault_fs_unclaimed_list` lists them.
    names: Vec<String>,
    #[serde(default)]
    job: Option<String>,
}

/// The zips whose delete starts go by the vault's Overwriting setting, which
/// core reads; a Continue goes on with the mode it began with.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupDeleteParams {
    id: String,
    keys: Vec<String>,
    /// Delete now: what is not overwritten yet goes with no overwrite.
    #[serde(default)]
    now: bool,
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupKeyParams {
    id: String,
    key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupExportParams {
    id: String,
    keys: Vec<String>,
    dest_dir: String,
    /// Names this export for `job_status` and `job_stop`.
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultExportParams {
    id: String,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    password: Option<SecretString>,
    /// Encrypts the `.7z`. A `.7z` takes this or `archive_unencrypted`, never both.
    #[serde(default)]
    archive_password: Option<SecretString>,
    /// The `.7z` gets no password: anyone who gets the file reads the vault.
    #[serde(default)]
    archive_unencrypted: bool,
    #[serde(default)]
    seven_zip: Option<upriv_core::settings::vault_settings::VaultSevenZipSection>,
    /// `.upriv-meta/` of a `.7z` or a plain-text `.zip` carries the file-manager layout.
    #[serde(default)]
    include_workspace: bool,
    /// `.upriv-meta/` of a `.7z` or a plain-text `.zip` carries the vault settings.
    #[serde(default)]
    include_settings: bool,
    /// Backup folders to include in the store zip.
    #[serde(default)]
    include_backups: upriv_core::BackupScope,
    /// The folder the export file goes into, named after the vault and what it holds.
    dest_dir: String,
    /// Names this export for `job_status` and `job_stop`.
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupWriteParams {
    id: String,
    /// Names this save for `job_status` and `job_stop`.
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultImportStoreParams {
    settings: VaultSettings,
    archive_path: String,
    /// The name a folder's picker showed, when the path does not end in it.
    #[serde(default)]
    name: Option<String>,
    /// The backups the vault carries join the new vault's backups.
    #[serde(default)]
    keep_backups: bool,
    job: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultImport7zParams {
    settings: VaultSettings,
    password: SecretString,
    /// The unlock effort the new store is sealed with.
    kdf: KdfCost,
    archive_path: String,
    /// Left out, or empty, for a `.7z` with nothing encrypted.
    #[serde(default)]
    archive_password: Option<SecretString>,
    job: String,
    #[serde(default)]
    welcome: Option<super::VaultWelcomeParams>,
    /// Keep the file-manager layout the archive carries.
    #[serde(default)]
    keep_workspace: bool,
    /// The person chose to import without the items that cannot be imported.
    #[serde(default)]
    leave_out: bool,
    /// The person chose to import an archive that unpacks to a lot of data.
    #[serde(default)]
    allow_large: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultImportFilesZipParams {
    settings: VaultSettings,
    password: SecretString,
    /// The unlock effort the new store is sealed with.
    kdf: KdfCost,
    archive_path: String,
    job: String,
    #[serde(default)]
    welcome: Option<super::VaultWelcomeParams>,
    /// Keep the file-manager layout the archive carries.
    #[serde(default)]
    keep_workspace: bool,
    /// The person chose to import without the items that cannot be imported.
    #[serde(default)]
    leave_out: bool,
    /// The person chose to import an archive that unpacks to a lot of data.
    #[serde(default)]
    allow_large: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultImportOsPathParams {
    settings: VaultSettings,
    password: SecretString,
    /// The unlock effort the new store is sealed with.
    kdf: KdfCost,
    /// The chosen file or folder.
    archive_path: String,
    job: String,
    #[serde(default)]
    welcome: Option<super::VaultWelcomeParams>,
    /// The person chose to import without the items that cannot be imported.
    #[serde(default)]
    leave_out: bool,
}

/// What was chosen, which says how it is examined.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum VaultImportProbeParams {
    /// Read at once, so it takes no job.
    Zip { archive_path: String },
    SevenZip {
        archive_path: String,
        /// Left out, or empty, to ask whether the `.7z` has a password.
        #[serde(default)]
        archive_password: Option<SecretString>,
        job: String,
    },
    Folder {
        archive_path: String,
        /// The name its picker showed, when the path does not end in it.
        #[serde(default)]
        name: Option<String>,
        job: String,
    },
}

/// The path of what was chosen, as the picker gave it: a name may end in a space.
fn chosen_path(path: &str) -> Result<&str, RpcResponse> {
    if path.trim().is_empty() {
        return Err(err("invalid_request", "source path is required".into()));
    }
    Ok(path)
}

/// What the person said about the items that cannot be imported (`leaveOut`).
fn blocked_items(leave_out: bool) -> BlockedItems {
    if leave_out {
        BlockedItems::LeaveOut
    } else {
        BlockedItems::Refuse
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppShutdownParams {
    /// The quit dialog's Close now.
    #[serde(default)]
    now: bool,
}

/// A normal quit is closing vaults and the person chose Close now: stop every
/// job that can still stop, hurry the closes, and stop waiting for wipes.
/// Returns at once; the quit already running finishes the Close now way.
pub fn hurry_shutdown() {
    stop_jobs_for_quit();
    upriv_core::hurry_partials();
    upriv_core::hurry_trace_cleanup();
    if let Ok(Some(root)) = data_folder_to_close() {
        upriv_core::hurry_quit(&root);
    }
}

/// The data folder whose vaults a quit closes. With none open, opening, or
/// closing it looks for none: a drive that hangs holds no quit.
fn data_folder_to_close() -> Result<Option<upriv_core::DataFolder>, RpcResponse> {
    if upriv_core::vault_activity_blocks_root_switch() {
        optional_data_folder()
    } else {
        Ok(None)
    }
}

/// The daemon waits for its workers before it exits. A normal quit lets the
/// app's jobs end first, so what is left here has no window to finish in:
/// every job that can still stop, running or queued, stops within one buffer
/// and removes what it wrote. A job in its last step finishes.
fn stop_jobs_for_quit() {
    let stopped = upriv_core::stop_all_jobs();
    if stopped > 0 {
        let count = stopped.to_string();
        upriv_core::logging::log_event(
            upriv_core::logging::LogLevel::Info,
            "jobs_stopped_on_quit",
            &[("count", count.as_str())],
        );
    }
}

/// The `app_shutdown` is the quit dialog's Close now. Params it cannot read
/// mean the full close: quit always runs.
pub fn shutdown_is_now(params: &Value) -> bool {
    AppShutdownParams::deserialize(params).is_ok_and(|parsed| parsed.now)
}

pub(super) fn app_shutdown(params: Value) -> RpcResponse {
    let now = shutdown_is_now(&params);
    stop_jobs_for_quit();
    let response = match data_folder_to_close() {
        Ok(Some(root)) => {
            let closed = if now {
                close_all_vaults_now(&root)
            } else {
                close_all_vaults(&root)
            };
            match closed {
                Ok(_) => ok(json!(null)),
                Err(error) => map_core_err(error),
            }
        }
        Ok(None) => ok(json!(null)),
        Err(response) => response,
    };
    // Clear any remaining tracked sensitive copy (such as a password copy when
    // no vault was open) before the daemon exits.
    upriv_core::clipboard::clear_on_shutdown();
    // A normal quit waits for the plain-text file a stop left to be
    // overwritten, as a close already running finishes first. Close now does
    // not, also at the core's exit: what the wipe has not reached keeps its
    // record for the next launch. The previews and Trash items the system kept
    // of the closed vaults' files get two minutes at most, and Close now gives
    // them none.
    if now {
        upriv_core::hurry_partials();
        upriv_core::hurry_trace_cleanup();
    } else {
        upriv_core::wait_for_partials();
        upriv_core::wait_for_trace_cleanup();
    }
    response
}

/// The direct children of the folders the explorer shows.
pub(super) fn vault_fs_list(params: Value) -> RpcResponse {
    let parsed: VaultFsPathsParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    answer(fs_list(&root, parsed.id.trim(), &parsed.paths))
}

/// The entries whose name holds the query, and the folders that lead to them.
pub(super) fn vault_fs_search(params: Value) -> RpcResponse {
    let parsed: VaultFsSearchParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    answer(fs_search(&root, parsed.id.trim(), &parsed.query))
}

/// Every file of the open vault that cannot be read in full.
pub(super) fn vault_fs_problems(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    answer(fs_problems(&root, parsed.id.trim()))
}

/// Whether each path is a file, a folder, or gone.
pub(super) fn vault_fs_stat(params: Value) -> RpcResponse {
    let parsed: VaultFsPathsParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    answer(fs_stat(&root, parsed.id.trim(), &parsed.paths))
}

fn answer<T: serde::Serialize>(result: upriv_core::Result<T>) -> RpcResponse {
    match result {
        Ok(value) => match serde_json::to_value(&value) {
            Ok(value) => ok(value),
            Err(error) => err("internal_error", error.to_string()),
        },
        Err(error) => map_core_err(error),
    }
}

/// The blobs the open vault keeps in `unclaimed/`: files it can put back,
/// and pieces no index names.
pub(super) fn vault_fs_unclaimed_list(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_unclaimed_list(&root, parsed.id.trim()) {
        Ok(items) => {
            let items: Vec<Value> = items
                .into_iter()
                .map(|item| {
                    let file = item.file.map(|file| {
                        json!({
                            "path": file.path,
                            "size": file.size,
                            "modifiedAt": file.modified_at,
                            "currentModifiedAt": file.current_modified_at,
                        })
                    });
                    json!({
                        "name": item.name,
                        "size": item.size,
                        "foundAt": item.found_at,
                        "file": file,
                    })
                })
                .collect();
            ok(json!({ "items": items }))
        }
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_unclaimed_put_back(params: Value) -> RpcResponse {
    let parsed: VaultUnclaimedParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.names.is_empty() {
        return err("invalid_request", "names is required".into());
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_unclaimed_put_back(&root, parsed.id.trim(), &parsed.names) {
        Ok((paths, revision)) => ok(json!({ "paths": paths, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

/// Delete Unclaimed data for good. `stopped`: the job's Stop ended its
/// overwrite, and what that had not reached was removed as it was.
pub(super) fn vault_fs_unclaimed_delete(params: Value) -> RpcResponse {
    let parsed: VaultUnclaimedDeleteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.names.is_empty() {
        return err("invalid_request", "names is required".into());
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_unclaimed_delete(
        &root,
        parsed.id.trim(),
        &parsed.names,
        parsed.job.as_deref(),
    ) {
        Ok(deleted) => ok(fs_deleted_json(deleted)),
        Err(error) => map_core_err(error),
    }
}

/// What `vault_fs_delete` and `vault_fs_unclaimed_delete` answer.
fn fs_deleted_json(deleted: FsDeleted) -> Value {
    json!({ "revision": deleted.revision, "stopped": deleted.stopped })
}

pub(super) fn vault_fs_revision(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_tree_revision(&root, parsed.id.trim()) {
        Ok(revision) => ok(json!({ "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_preview_fits(params: Value) -> RpcResponse {
    let parsed: VaultFsPreviewParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_preview_fits(&root, parsed.id.trim(), &parsed.path, parsed.kind) {
        Ok(fit) => ok(json!(fit)),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_read(params: Value) -> RpcResponse {
    let parsed: VaultFsPathParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_read_file(&root, parsed.id.trim(), &parsed.path) {
        Ok(bytes) => file_response(bytes),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_read_range(params: Value) -> RpcResponse {
    let parsed: VaultFsRangeParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_read_range(
        &root,
        parsed.id.trim(),
        &parsed.path,
        parsed.offset,
        parsed.len,
    ) {
        Ok(bytes) => file_response(bytes),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_write(params: Value) -> RpcResponse {
    let parsed: VaultFsWriteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_write_file(&root, parsed.id.trim(), &parsed.path, &parsed.content.0) {
        Ok(revision) => ok(json!({ "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_write_range(params: Value) -> RpcResponse {
    let parsed: VaultFsWriteRangeParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match upriv_core::fs_write_range(
        &root,
        parsed.id.trim(),
        &parsed.path,
        parsed.offset,
        &parsed.content.0,
    ) {
        Ok(revision) => ok(json!({ "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_import_os_file(params: Value) -> RpcResponse {
    let parsed: VaultFsImportOsFileParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let source_folder = Path::new(&parsed.source_folder);
    if !source_folder.is_absolute() {
        return err(
            "invalid_request",
            "sourceFolder must be an absolute path".into(),
        );
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_import_from_os_path(
        &root,
        parsed.id.trim(),
        &parsed.parent_path,
        &parsed.name,
        Path::new(&parsed.os_path),
        source_folder,
        &parsed.job,
    ) {
        Ok(file) => ok(json!({
            "path": file.path,
            "revision": file.revision,
            "changed": file.changed,
        })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_truncate(params: Value) -> RpcResponse {
    let parsed: VaultFsTruncateParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_truncate(&root, parsed.id.trim(), &parsed.path, parsed.size) {
        Ok(revision) => ok(json!({ "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_create_file(params: Value) -> RpcResponse {
    let parsed: VaultFsCreateParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_create_file(&root, parsed.id.trim(), &parsed.parent_path, &parsed.name) {
        Ok((path, revision)) => ok(json!({ "path": path, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_create_folder(params: Value) -> RpcResponse {
    let parsed: VaultFsCreateParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_create_folder(&root, parsed.id.trim(), &parsed.parent_path, &parsed.name) {
        Ok((path, revision)) => ok(json!({ "path": path, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_ensure_folder(params: Value) -> RpcResponse {
    let parsed: VaultFsCreateParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_ensure_folder(&root, parsed.id.trim(), &parsed.parent_path, &parsed.name) {
        Ok((path, revision)) => ok(json!({ "path": path, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

/// Delete files and folders, answered as [`vault_fs_unclaimed_delete`] is.
pub(super) fn vault_fs_delete(params: Value) -> RpcResponse {
    let parsed: VaultFsDeleteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_delete(
        &root,
        parsed.id.trim(),
        &parsed.paths,
        parsed.job.as_deref(),
    ) {
        Ok(deleted) => ok(fs_deleted_json(deleted)),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_rename(params: Value) -> RpcResponse {
    let parsed: VaultFsRenameParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_rename(&root, parsed.id.trim(), &parsed.path, &parsed.new_name) {
        Ok((path, revision)) => ok(json!({ "path": path, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_os_path(params: Value) -> RpcResponse {
    let parsed: VaultFsPathParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    // The vault row and the in-app file manager ask to show their folder
    // actions. No OS folder is normal: the switch is off, no folder is listed,
    // or this is a phone; the UI then offers none.
    match fs_os_path(&root, parsed.id.trim(), &parsed.path) {
        Ok(OsFolder::Path(path)) => match path_utf8(&path) {
            Ok(os_path) => ok(json!({ "osPath": os_path, "state": "ready" })),
            Err(response) => response,
        },
        Ok(OsFolder::Attaching) => ok(json!({ "osPath": null, "state": "attaching" })),
        Ok(OsFolder::None) => ok(json!({ "osPath": null, "state": "none" })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_fs_move(params: Value) -> RpcResponse {
    let parsed: VaultFsMoveParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match fs_move(
        &root,
        parsed.id.trim(),
        &parsed.from_paths,
        &parsed.to_folder_path,
    ) {
        Ok((moved, revision)) => ok(json!({ "moved": moved, "revision": revision })),
        Err(error) => map_core_err(error),
    }
}

/// Put a copy made in an open vault's file manager on the system clipboard,
/// marked sensitive, cleared after the vault's clipboard timer when enabled,
/// and cleared at the vault's close while still in place.
pub(super) fn vault_fs_clipboard_write(params: Value) -> RpcResponse {
    let parsed: VaultFsClipboardParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match upriv_core::clipboard::write_for_vault(&root, parsed.id.trim(), parsed.text.as_str()) {
        Ok(()) => ok(Value::Null),
        Err(error) => map_core_err(error),
    }
}

/// Put a copied password on the system clipboard, marked sensitive, cleared
/// after `[passwords].clipboard_clear_seconds` and on desktop shutdown while
/// still in place.
pub(super) fn clipboard_write_sensitive(params: Value) -> RpcResponse {
    let parsed: ClipboardWriteSensitiveParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let clear_seconds = upriv_core::current_password_settings().clipboard_clear_seconds;
    match upriv_core::clipboard::write_sensitive_password(parsed.text.as_str(), clear_seconds) {
        Ok(()) => ok(Value::Null),
        Err(error) => map_core_err(error),
    }
}

/// Check whether a tracked sensitive copy has passed its deadline (after sleep
/// or returning to the foreground on Android) and clear it while still in place.
pub(super) fn clipboard_check_expired() -> RpcResponse {
    let cleared = upriv_core::clipboard::check_expired();
    ok(json!({ "cleared": cleared }))
}

/// Generate a random password using the OS CSPRNG in `upriv-core`.
pub(super) fn password_generate(params: Value) -> RpcResponse {
    let parsed: PasswordGenerateParams = if params.is_null() {
        PasswordGenerateParams { length: None }
    } else {
        match serde_json::from_value(params) {
            Ok(v) => v,
            Err(error) => return err("invalid_request", error.to_string()),
        }
    };
    let length = parsed
        .length
        .unwrap_or_else(|| upriv_core::current_password_settings().generated_vault_length as usize);
    match upriv_core::generate_password(length) {
        Some(password) => ok(json!({ "password": password.as_str() })),
        None => err(
            "invalid_request",
            format!(
                "length must be between {} and {}",
                upriv_core::PASSWORD_LENGTH_MIN,
                upriv_core::PASSWORD_LENGTH_MAX
            ),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultDeleteParams {
    id: String,
    /// How the files go: the person's choice, always sent.
    mode: DeleteMode,
    /// Also remove what this vault wrote to its folders outside the data
    /// folder.
    #[serde(default)]
    outside_backups: bool,
    /// Delete now: what is not overwritten yet goes with no overwrite.
    #[serde(default)]
    now: bool,
    job: String,
}

/// Delete a closed vault, as a job, with the mode the person chose. A delete
/// that did not finish goes on from what is left, with the choice it began
/// with.
pub(super) fn vault_delete(params: Value) -> RpcResponse {
    let parsed: VaultDeleteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let choice = VaultDeletingSection {
        outside_backups: parsed.outside_backups,
        overwrite: parsed.mode,
        identity: None,
    };
    let deleted = delete_vault(&root, parsed.id.trim(), choice, parsed.now, &parsed.job);
    match deleted {
        Ok(outcome) => ok(json!({
            "outside": outcome.outside.as_str(),
            "folders": outcome
                .folders
                .iter()
                .map(|folder| path_text(folder))
                .collect::<Vec<_>>(),
        })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_discard_import(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match abort_import_vault(&root, parsed.id.trim()) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

/// Read one already-open file descriptor into the open vault, as the job
/// `job`: under `name` made portable in the folder `parent_path`, or the first
/// free name there. Answers `{ path, changed }`: the path it took, and whether
/// another program wrote to the document while it was read.
///
/// The caller transferred ownership of `fd` (Android `detachFd`). Not a JSON
/// RPC: a desktop daemon must not import an arbitrary process file descriptor.
pub fn ingest_content_fd(
    vault_id: &str,
    parent_path: &str,
    name: &str,
    fd: i32,
    job: &str,
) -> RpcResponse {
    if fd < 0 {
        return err("invalid_request", "import file is unavailable".into());
    }
    #[cfg(unix)]
    {
        use std::fs::File;
        use std::os::unix::io::FromRawFd;
        // SAFETY: the caller moved this descriptor in and will not close it.
        let file = unsafe { File::from_raw_fd(fd) };
        let root = match require_data_folder() {
            Ok(root) => root,
            Err(response) => return response,
        };
        match ingest_import_file(&root, vault_id.trim(), parent_path, name, file, job) {
            Ok(file) => ok(json!({ "path": file.path, "changed": file.changed })),
            Err(error) => map_core_err(error),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (vault_id, parent_path, name, fd, job);
        err("not_implemented", "content import is unavailable".into())
    }
}

pub(super) fn vault_export_capabilities(_params: Value) -> RpcResponse {
    ok(json!({ "sevenZip": seven_zip_export_available() }))
}

/// Write `{display_name}.zip` or `.7z` into the chosen folder. Returns when the file is in place, when it fails, or when
/// `job_stop` stops it.
pub(super) fn vault_export(params: Value) -> RpcResponse {
    let parsed: VaultExportParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let dest_dir = std::path::PathBuf::from(parsed.dest_dir.trim());
    if !dest_dir.is_absolute() {
        return err("invalid_request", "destDir must be an absolute path".into());
    }
    let archive_protection_named = match &parsed.archive_password {
        Some(password) => !password.is_empty() && !parsed.archive_unencrypted,
        None => parsed.archive_unencrypted,
    };
    if parsed.format.as_deref() == Some("seven_zip") && !archive_protection_named {
        return err(
            "invalid_request",
            "a seven_zip export takes archivePassword or archiveUnencrypted".into(),
        );
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let include = ExportInclude {
        workspace: parsed.include_workspace,
        settings: parsed.include_settings,
    };
    let exported = match parsed.format.as_deref().unwrap_or("store_zip") {
        "seven_zip" => export_logical_seven_zip(
            &root,
            parsed.id.trim(),
            secret_bytes(parsed.password.as_ref()),
            parsed.archive_password.as_ref().map(SecretString::as_bytes),
            parsed.seven_zip.as_ref(),
            include,
            &dest_dir,
            &parsed.job,
        ),
        "plain_zip" => export_plain_zip(
            &root,
            parsed.id.trim(),
            secret_bytes(parsed.password.as_ref()),
            include,
            &dest_dir,
            &parsed.job,
        ),
        _ => export_store_zip(
            &root,
            parsed.id.trim(),
            StoreExportInclude {
                backups: parsed.include_backups,
            },
            &dest_dir,
            &parsed.job,
        ),
    };
    match exported {
        Ok(file) => match path_utf8(&file.path) {
            Ok(path) => {
                // Files kept with zeros where their data was missing or
                // damaged, as the file manager names them.
                let unreadable: Vec<String> = file
                    .unreadable
                    .iter()
                    .map(|logical| upriv_core::store::to_ui_path(logical))
                    .collect();
                ok(json!({ "path": path, "size": file.size, "unreadable": unreadable }))
            }
            Err(response) => response,
        },
        Err(error) => map_core_err(error),
    }
}

/// Make a vault from the one a `.zip`, a folder, or a backup holds, which
/// keeps its password. Answers the vault, the encrypted parts of it that were
/// damaged there (`partsDamaged`), and the backups of it left out
/// (`backupsLeftOut`).
pub(super) fn vault_import_store(params: Value) -> RpcResponse {
    let parsed: VaultImportStoreParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let path = match chosen_path(&parsed.archive_path) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let imported = import_store(
        &root,
        parsed.settings,
        path,
        parsed.name.as_deref(),
        parsed.keep_backups,
        &parsed.job,
    );
    match imported {
        Ok(imported) => match vault_list_item(&root, &imported.id) {
            Ok(item) => ok(json!({
                "vault": super::vault_list_item_json(&item),
                "partsDamaged": imported.parts_damaged,
                "backupsLeftOut": imported.backups_left_out,
            })),
            Err(error) => map_core_err(error),
        },
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_import_7z(params: Value) -> RpcResponse {
    let parsed: VaultImport7zParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.password.is_empty() {
        return err("invalid_request", "password is required".into());
    }
    let path = match chosen_path(&parsed.archive_path) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let extras = ImportExtras {
        welcome: parsed
            .welcome
            .as_ref()
            .map(super::VaultWelcomeParams::as_core),
        keep_workspace: parsed.keep_workspace,
    };
    let imported = import_logical_seven_zip_path(
        &root,
        parsed.settings,
        parsed.password.as_bytes(),
        parsed.kdf,
        Path::new(path),
        secret_bytes(parsed.archive_password.as_ref()),
        extras,
        ArchiveAnswers {
            blocked_items: blocked_items(parsed.leave_out),
            allow_large: parsed.allow_large,
        },
        &parsed.job,
    );
    match imported {
        Ok(imported) => imported_vault_answer(&root, imported),
        Err(error) => map_core_err(error),
    }
}

/// The answer of an import that filled a new vault: the vault, `leftOut`
/// (the items left out because they could not be imported), `renamed` (the
/// names the vault made portable), `changed` (the files that changed while
/// they were read), `unreadable` (the files that could not be read once the
/// copy began), `notReached` (how many files a stop kept out), and `stopped`
/// (the person stopped it). `removed` is true when that stop deleted the
/// vault because no file got in: the answer then has no vault.
fn imported_vault_answer(root: &DataFolder, imported: ImportedVault) -> RpcResponse {
    match vault_list_item(root, &imported.id) {
        Ok(item) => ok(json!({
            "vault": super::vault_list_item_json(&item),
            "leftOut": imported.left_out,
            "renamed": imported.renamed,
            "changed": imported.changed,
            "unreadable": super::unreadable_json(&imported.unreadable),
            "notReached": imported.not_reached,
            "stopped": imported.stopped,
            "removed": false,
        })),
        Err(_) if imported.stopped && vault_folder_missing(root, &imported.id) => ok(json!({
            "leftOut": imported.left_out,
            "unreadable": super::unreadable_json(&imported.unreadable),
            "notReached": imported.not_reached,
            "stopped": true,
            "removed": true,
        })),
        Err(error) => map_core_err(error),
    }
}

/// The vault folder is gone. A stop that imported nothing deletes it, and the
/// answer says `removed` only then.
fn vault_folder_missing(root: &DataFolder, id: &str) -> bool {
    match root.vault_dir(id) {
        Ok(dir) => !dir.host_exists(),
        Err(_) => false,
    }
}

pub(super) fn vault_import_files_zip(params: Value) -> RpcResponse {
    let parsed: VaultImportFilesZipParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.password.is_empty() {
        return err("invalid_request", "password is required".into());
    }
    let path = match chosen_path(&parsed.archive_path) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let extras = ImportExtras {
        welcome: parsed
            .welcome
            .as_ref()
            .map(super::VaultWelcomeParams::as_core),
        keep_workspace: parsed.keep_workspace,
    };
    let imported = import_logical_files_zip_path(
        &root,
        parsed.settings,
        parsed.password.as_bytes(),
        parsed.kdf,
        Path::new(path),
        extras,
        ArchiveAnswers {
            blocked_items: blocked_items(parsed.leave_out),
            allow_large: parsed.allow_large,
        },
        &parsed.job,
    );
    match imported {
        Ok(imported) => imported_vault_answer(&root, imported),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn vault_import_os_path(params: Value) -> RpcResponse {
    let parsed: VaultImportOsPathParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.password.is_empty() {
        return err("invalid_request", "password is required".into());
    }
    let path = match chosen_path(&parsed.archive_path) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match import_logical_os_path(
        &root,
        parsed.settings,
        parsed.password.as_bytes(),
        parsed.kdf,
        Path::new(path),
        parsed
            .welcome
            .as_ref()
            .map(super::VaultWelcomeParams::as_core),
        blocked_items(parsed.leave_out),
        &parsed.job,
    ) {
        Ok(imported) => imported_vault_answer(&root, imported),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportRoomParams {
    /// The bytes of every file the walk listed.
    bytes: u64,
    files: u64,
    /// The largest of those files.
    largest: u64,
}

/// The room for an import whose walk ran outside core (the file manager's
/// batch, a phone's picked folder). Answers `limit`: when a file is above the
/// largest the data folder's drive holds, that largest size, and the caller
/// leaves those files out and asks again; otherwise `null`. Files that do not
/// fit fail with `import_space_short`.
pub(super) fn import_room_rpc(params: Value) -> RpcResponse {
    let parsed: ImportRoomParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match import_room(&root, parsed.bytes, parsed.files, parsed.largest) {
        Ok(limit) => ok(json!({ "limit": limit })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultImportIntoParams {
    id: String,
    password: SecretString,
    /// The chosen file or folder.
    source: String,
    /// The name it lands under when `source` does not end in it: a phone's
    /// picked folder, mounted at `/upriv-saf-tree/<key>`, sends its picker's
    /// name. Left out, the path's own name is used.
    #[serde(default)]
    name: Option<String>,
    /// The person chose to import without the items that cannot be imported.
    #[serde(default)]
    leave_out: bool,
    /// Back up when it ends: the close writes a backup, also when the vault's
    /// backups are off, and none when this is off.
    backup: bool,
    job: String,
}

/// Import a chosen file or folder into a closed vault. Answers where it
/// landed, the files that went in, those left out (counted, or named as
/// `unreadable`), `stopped`, the open's `storageReset`, and the close as
/// `vault_close` answers it (`close`).
pub(super) fn vault_import_into(params: Value) -> RpcResponse {
    let parsed: VaultImportIntoParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.password.is_empty() {
        return err("invalid_request", "password is required".into());
    }
    let source = match chosen_path(&parsed.source) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let chosen = ChosenItem {
        path: Path::new(source),
        name: parsed.name.as_deref(),
    };
    match import_into_vault(
        &root,
        &parsed.id,
        parsed.password.as_bytes(),
        chosen,
        blocked_items(parsed.leave_out),
        parsed.backup,
        &parsed.job,
    ) {
        Ok(imported) => {
            let mut answer = json!({
                "name": imported.name,
                "imported": imported.imported,
                "leftOut": imported.left_out,
                "renamed": imported.renamed,
                "changed": imported.changed,
                "unreadable": super::unreadable_json(&imported.unreadable),
                "notReached": imported.not_reached,
                "stopped": imported.stopped,
                "close": super::close_outcome_json(&imported.closed),
            });
            // As `vault_open` answers it: there only when the open reset it.
            if let Some(reset) = imported.storage_reset {
                answer["storageReset"] = json!(reset);
            }
            ok(answer)
        }
        Err(error) => map_core_err(error),
    }
}

/// Examine what the person chose before a vault is made from it
/// ([`import_probe_json`]). `ok` is false only for a `.7z` the password does
/// not open.
pub(super) fn vault_import_probe(params: Value) -> RpcResponse {
    let parsed: VaultImportProbeParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let (VaultImportProbeParams::Zip { archive_path }
    | VaultImportProbeParams::SevenZip { archive_path, .. }
    | VaultImportProbeParams::Folder { archive_path, .. }) = &parsed;
    let path = match chosen_path(archive_path) {
        Ok(path) => path,
        Err(response) => return response,
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let probed = match &parsed {
        VaultImportProbeParams::Zip { .. } => probe_import_zip(&root, path),
        VaultImportProbeParams::SevenZip {
            archive_password,
            job,
            ..
        } => probe_logical_seven_zip_path(
            &root,
            Path::new(path),
            secret_bytes(archive_password.as_ref()),
            job,
        ),
        VaultImportProbeParams::Folder { name, job, .. } => {
            let chosen = ChosenItem {
                path: Path::new(path),
                name: name.as_deref(),
            };
            probe_import_folder(chosen, job)
        }
    };
    match probed {
        Ok(probe) => ok(import_probe_json(&probe)),
        Err(UprivError::WrongPassword) => ok(json!({ "ok": false })),
        Err(error) => map_core_err(error),
    }
}

/// What a probe found: `kind` (what was chosen is), the vault's own name when
/// it shows one (`vaultName`), the settings it carries and the unlock effort
/// beside them (`settings`, `kdf`), or `settingsTooNew` when they are a newer
/// Upriv's, which the wizard does not use; whether it carries a file manager
/// layout (`carriesWorkspace`); the backups a vault brings (`backupCount`) and
/// what was chosen with it that is not its own (`otherItems`); and why files
/// that hold a vault go in as files (`note`).
fn import_probe_json(probe: &ImportProbe) -> Value {
    let mut body = json!({
        "ok": true,
        "kind": probe.kind.as_str(),
        "vaultName": probe.vault_name,
        "settingsTooNew": probe.settings.too_new(),
        "carriesWorkspace": probe.workspace,
        "backupCount": probe.backups,
        "otherItems": probe.other_items,
        "note": probe.note.map(ImportNote::as_str),
    });
    if let Some(carried) = probe.settings.read() {
        body["settings"] = json!(carried.settings);
        body["kdf"] = json!(carried.kdf);
    }
    body
}

/// Clear what a crash left from a job: the vaults whose create or store copy
/// never finished and identifiable partial exports. Report unverifiable files without paths.
pub(super) fn vault_unfinished_sweep(_params: Value) -> RpcResponse {
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match sweep_unfinished(&root) {
        Ok(swept) => ok(json!({
            "needsReview": swept.needs_review,
            "removedVaults": swept.removed_vaults,
            "unconfirmedBackups": swept.unconfirmed_backups,
        })),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn backup_list(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match backup_listing(&root, parsed.id.trim()) {
        Ok(listing) => ok(serde_json::to_value(listing).unwrap_or(json!(null))),
        Err(error) => map_core_err(error),
    }
}

/// Zip the closed vault into `saves/` where its backups go, now. Returns the
/// new save, the folder it went to when that changed, or `job_stopped` when
/// `job_stop` stopped it first.
pub(super) fn backup_write(params: Value) -> RpcResponse {
    let parsed: BackupWriteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match save_backup_now(&root, parsed.id.trim(), &parsed.job) {
        Ok(saved) => ok(json!({
            "backup": saved.entry,
            "switched": saved.switched,
            "outsideBackups": saved.outside_backups,
        })),
        Err(error) => map_core_err(error),
    }
}

/// Delete backups of a closed vault, as a job, by the vault's Overwriting
/// setting. `keptFolders` names the folders that did not answer: their zips
/// stay listed as not fully deleted.
pub(super) fn backup_delete(params: Value) -> RpcResponse {
    let parsed: BackupDeleteParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let deleted = delete_backups(
        &root,
        parsed.id.trim(),
        &parsed.keys,
        parsed.now,
        &parsed.job,
    );
    match deleted {
        Ok(outcome) => ok(json!({
            "removed": outcome.removed,
            "keptFolders": outcome
                .kept_folders
                .iter()
                .map(|folder| path_text(folder))
                .collect::<Vec<_>>(),
        })),
        Err(error) => map_core_err(error),
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum PreviewTarget {
    Vault { id: String },
    Folder { row: Option<u32> },
}

pub(super) fn backup_preview(params: Value) -> RpcResponse {
    let preview = match serde_json::from_value(params) {
        Ok(PreviewTarget::Vault { id }) => {
            let root = match require_data_folder() {
                Ok(root) => root,
                Err(response) => return response,
            };
            upriv_core::backup_preview(&root, &id)
        }
        Ok(PreviewTarget::Folder { row }) => upriv_core::data_folder_backup_preview(row),
        Err(error) => return err("invalid_request", error.to_string()),
    };
    match preview {
        Ok(items) => ok(json!(items)),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn backup_destinations(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match upriv_core::backup_destinations(&root, parsed.id.trim()) {
        Ok(destinations) => ok(json!(destinations)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupMoveParams {
    id: String,
    keys: Vec<String>,
    dest_dir: String,
    job: String,
}

pub(super) fn backup_move(params: Value) -> RpcResponse {
    let parsed: BackupMoveParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.keys.is_empty() {
        return err("invalid_request", "keys is required".into());
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match upriv_core::move_backups(
        &root,
        parsed.id.trim(),
        &parsed.keys,
        std::path::Path::new(&parsed.dest_dir),
        &parsed.job,
    ) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupFollowRenameParams {
    id: String,
    previous_id: String,
    take_others: bool,
    job: String,
}

pub(super) fn backup_follow_rename(params: Value) -> RpcResponse {
    let parsed: BackupFollowRenameParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match upriv_core::follow_vault_rename(
        &root,
        parsed.id.trim(),
        parsed.previous_id.trim(),
        parsed.take_others,
        &parsed.job,
    ) {
        Ok(followed) => ok(json!(followed)),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn backup_save(params: Value) -> RpcResponse {
    let parsed: BackupKeyParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match save_backup(&root, parsed.id.trim(), parsed.key.trim()) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

/// Copy one backup, or bundle several, into the chosen folder. Returns when
/// the file is in place, when it fails, or when `job_stop` stops it.
pub(super) fn backup_export(params: Value) -> RpcResponse {
    let parsed: BackupExportParams = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.keys.is_empty() {
        return err("invalid_request", "keys is required".into());
    }
    let dest_dir = std::path::PathBuf::from(parsed.dest_dir.trim());
    if !dest_dir.is_absolute() {
        return err("invalid_request", "destDir must be an absolute path".into());
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match export_backups(
        &root,
        parsed.id.trim(),
        &parsed.keys,
        &dest_dir,
        &parsed.job,
    ) {
        Ok(file) => match path_utf8(&file.path) {
            Ok(path) => ok(json!({
                "path": path,
                "size": file.size,
                "partsDamaged": file.parts_damaged,
            })),
            Err(response) => response,
        },
        Err(error) => map_core_err(error),
    }
}

#[cfg(test)]
mod file_buffer_tests {
    use super::*;

    #[test]
    fn file_rpc_keeps_wire_shape_and_decodes_into_the_guarded_buffer() {
        let response = file_response(vec![0, 255, 1]);
        assert_eq!(response.result, Some(json!({"contentB64":"AP8B","size":3})));
        let write: VaultFsWriteParams = serde_json::from_value(json!({
            "id":"fixture", "path":"/note", "contentB64":" AP8B "
        }))
        .unwrap();
        assert_eq!(write.content.0, [0, 255, 1]);
        let invalid = vault_fs_write_range(json!({
            "id":"fixture", "path":"/note", "offset":0, "contentB64":"AP8B!!"
        }));
        assert_eq!(invalid.error.unwrap().code, "invalid_request");
    }
}

#[cfg(test)]
mod import_probe_tests {
    use upriv_core::{CarriedSettings, CarriedVaultSettings, ImportProbeKind};

    use super::*;

    fn nothing_carried(kind: ImportProbeKind) -> ImportProbe {
        ImportProbe {
            kind,
            settings: CarriedSettings::None,
            vault_name: None,
            workspace: false,
            backups: 0,
            other_items: 0,
            note: None,
        }
    }

    #[test]
    fn a_vault_answers_its_name_its_settings_and_what_was_chosen_with_it() {
        let settings: VaultSettings = serde_json::from_value(json!({
            "vault": { "id": "notes", "display_name": "My notes", "order": 1 },
            "storage": { "mode": "encrypted" }
        }))
        .unwrap();
        let effort = json!({ "memoryMib": 256, "passes": 8 });
        let carried = CarriedVaultSettings {
            settings: settings.clone(),
            kdf: serde_json::from_value(effort.clone()).unwrap(),
        };
        let body = import_probe_json(&ImportProbe {
            settings: CarriedSettings::Read(Box::new(carried)),
            vault_name: Some("My notes".into()),
            backups: 2,
            other_items: 3,
            ..nothing_carried(ImportProbeKind::Store)
        });
        assert_eq!(
            body,
            json!({
                "ok": true,
                "kind": "store",
                "vaultName": "My notes",
                "settingsTooNew": false,
                "carriesWorkspace": false,
                "backupCount": 2,
                "otherItems": 3,
                "note": null,
                "settings": settings,
                "kdf": effort,
            })
        );
    }

    #[test]
    fn files_answer_why_a_vault_they_hold_goes_in_as_files() {
        for (kind, note, wire) in [
            (
                ImportProbeKind::Folder,
                ImportNote::SeveralVaults,
                ["folder", "several_vaults"],
            ),
            (
                ImportProbeKind::FilesZip,
                ImportNote::DataFolder,
                ["files_zip", "data_folder"],
            ),
            (
                ImportProbeKind::SevenZip,
                ImportNote::VaultIn7z,
                ["seven_zip", "vault_in_7z"],
            ),
        ] {
            let body = import_probe_json(&ImportProbe {
                note: Some(note),
                ..nothing_carried(kind)
            });
            assert_eq!([&body["kind"], &body["note"]], wire);
        }
    }

    #[test]
    fn settings_a_newer_upriv_wrote_are_named_and_left_out() {
        let body = import_probe_json(&ImportProbe {
            settings: CarriedSettings::TooNew,
            workspace: true,
            ..nothing_carried(ImportProbeKind::FilesZip)
        });
        assert_eq!(body["settingsTooNew"], true);
        assert_eq!(body["carriesWorkspace"], true);
        assert!(body.get("settings").is_none() && body.get("kdf").is_none());
    }
}
