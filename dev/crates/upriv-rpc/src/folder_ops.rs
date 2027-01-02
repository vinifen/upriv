//! Folder list RPCs: the status of a row of any list, where an unlock would
//! put a vault's files, an encrypted vault's unlocked folder after its open,
//! the phone trees this device's rows name, a plain-text record the person
//! forgets, the folders of a vault's backups and what each holds, a backup's
//! name and folder, and a list's choice for this run.

use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use upriv_core::folder_list::session::{list_pick, set_list_pick, Pick};
use upriv_core::folder_list::ListKind;
use upriv_core::{
    attach_unlocked_folder_with_decision, backup_folder_in_use as folder_in_use,
    backup_folder_list as list_folder, backup_folders as known_folders, data_folder_status,
    device_trees, folder_status, forget_backup_folder, plain_record_forget, rename_backup,
    unlocked_destination, unlocked_folder_info, AttachDecision, PlainRecordTarget, StatusList,
    VaultStorageMode,
};

use super::{err, map_core_err, ok, require_data_folder, RpcResponse};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FolderStatusParams {
    list: ListKind,
    /// The row's path. Absent for the data folder list's Default.
    #[serde(default)]
    path: Option<String>,
    /// The vault of a vault's list. Absent for the app's.
    #[serde(default)]
    vault: Option<String>,
}

/// The status of one row, within its own limit. Tiers 2 and 3: whether the
/// folder answers and takes a write, then what it holds. The data folder
/// list needs no data folder in use: Setup checks its rows too.
pub(super) fn folder_status_rpc(params: Value) -> RpcResponse {
    let parsed: FolderStatusParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let path = parsed.path.as_deref().map(str::trim);
    let list = match parsed.list {
        ListKind::DataFolder => {
            return match data_folder_status(path) {
                Ok(status) => ok(serde_json::to_value(status).unwrap_or(json!(null))),
                Err(error) => map_core_err(error),
            };
        }
        ListKind::UnlockedFolder => StatusList::UnlockedFolder,
        ListKind::BackupFolder => StatusList::BackupFolder,
    };
    let Some(path) = path else {
        return err("invalid_request", "path is required".into());
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let vault = parsed.vault.as_deref().map(str::trim);
    let status = folder_status(&root, list, path, vault);
    ok(serde_json::to_value(status).unwrap_or(json!(null)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachUnlockedFolderParams {
    id: String,
    /// Names this attach for `job_status` and `job_stop`.
    job: String,
    /// Optional explicit user decision after a `needs_confirmation` prompt.
    #[serde(default)]
    decision: Option<AttachDecision>,
}

/// Mount the open encrypted vault's unlocked folder, walking its chain, or
/// confirm/decline a pending unlocked-folder destination.
pub(super) fn vault_unlocked_folder_attach(params: Value) -> RpcResponse {
    let parsed: AttachUnlockedFolderParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match attach_unlocked_folder_with_decision(
        &root,
        parsed.id.trim(),
        &parsed.job,
        parsed.decision,
    ) {
        Ok(answer) => ok(serde_json::to_value(answer).unwrap_or(json!(null))),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultIdParams {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnlockedDestinationParams {
    id: String,
    mode: VaultStorageMode,
}

/// Where an unlock of the vault in `mode` would put its files on this
/// device, found before the password with nothing made.
pub(super) fn vault_unlocked_destination(params: Value) -> RpcResponse {
    let parsed: UnlockedDestinationParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match unlocked_destination(&root, parsed.id.trim(), parsed.mode) {
        Ok(answer) => ok(serde_json::to_value(answer).unwrap_or(json!(null))),
        Err(error) => map_core_err(error),
    }
}

/// A vault's unlocked folder on this device, for its Info window.
pub(super) fn vault_unlocked_folder_info(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match unlocked_folder_info(&root, parsed.id.trim()) {
        Ok(info) => ok(serde_json::to_value(info).unwrap_or(json!(null))),
        Err(error) => map_core_err(error),
    }
}

/// The storage-access trees this device's rows name, for a phone to mount.
/// With no data folder in use, those of the data folder list, which a
/// search checks.
pub(super) fn device_trees_rpc() -> RpcResponse {
    let root = upriv_core::chosen_data_folder().ok().flatten();
    ok(json!({ "trees": device_trees(root.as_ref()) }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlainRecordParams {
    id: String,
    /// The record that reads with this token.
    #[serde(default)]
    token: Option<String>,
    /// Every record of the vault that does not read. One of the two, never
    /// both.
    #[serde(default)]
    unreadable: bool,
}

/// Forget a plain-text folder on record, or every record of the vault that
/// does not read. Their files stay as they are.
pub(super) fn plain_record_forget_rpc(params: Value) -> RpcResponse {
    let parsed: PlainRecordParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let target = match (parsed.token, parsed.unreadable) {
        (Some(token), false) => PlainRecordTarget::Token(token.trim().to_string()),
        (None, true) => PlainRecordTarget::Unreadable,
        _ => {
            return err(
                "invalid_request",
                "give either token or unreadable: true".into(),
            )
        }
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match plain_record_forget(&root, parsed.id.trim(), &target) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupRenameParams {
    id: String,
    key: String,
    name: String,
}

/// Name a backup, which pins it, or take its name away.
pub(super) fn backup_rename(params: Value) -> RpcResponse {
    let parsed: BackupRenameParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match rename_backup(&root, parsed.id.trim(), parsed.key.trim(), &parsed.name) {
        Ok(entry) => ok(serde_json::to_value(entry).unwrap_or(json!(null))),
        Err(error) => map_core_err(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupFolderParams {
    id: String,
    folder: String,
}

/// The folders of a vault's backups, in the order the Backups window shows
/// them, and the order a backup tries this device's. No drive is asked.
pub(super) fn backup_folders(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match known_folders(&root, parsed.id.trim()) {
        Ok(folders) => ok(json!(folders)),
        Err(error) => map_core_err(error),
    }
}

/// The folder the vault's next backup goes to, each one before it asked
/// within its own limit.
pub(super) fn backup_folder_in_use(params: Value) -> RpcResponse {
    let parsed: VaultIdParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match folder_in_use(&root, parsed.id.trim()) {
        Ok(in_use) => ok(json!(in_use)),
        Err(error) => map_core_err(error),
    }
}

/// The backups one folder holds, asked within its own limit.
pub(super) fn backup_folder_list(params: Value) -> RpcResponse {
    let parsed: BackupFolderParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match list_folder(&root, parsed.id.trim(), parsed.folder.trim()) {
        Ok(listing) => ok(json!(listing)),
        Err(error) => map_core_err(error),
    }
}

pub(super) fn backup_folder_forget(params: Value) -> RpcResponse {
    let parsed: BackupFolderParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    match forget_backup_folder(&root, parsed.id.trim(), parsed.folder.trim()) {
        Ok(()) => ok(json!(null)),
        Err(error) => map_core_err(error),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FolderSessionParams {
    list: ListKind,
    vault: Option<String>,
    /// Absent reads the choice, and `null` clears it.
    #[serde(default, deserialize_with = "given")]
    set: Option<Option<Pick>>,
}

/// A field that is there, `null` included.
fn given<'de, D, T>(value: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(value).map(Some)
}

/// The choice of an unlocked folder or backup list for this run.
pub(super) fn folder_session(params: Value) -> RpcResponse {
    let parsed: FolderSessionParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if parsed.list == ListKind::DataFolder {
        return err(
            "invalid_request",
            "expected unlocked_folder or backup_folder".into(),
        );
    }
    let root = match require_data_folder() {
        Ok(root) => root,
        Err(response) => return response,
    };
    let (root, vault) = (root.root(), parsed.vault.as_deref());
    if let Some(pick) = parsed.set {
        set_list_pick(root, parsed.list, vault, pick);
    }
    ok(json!(list_pick(root, parsed.list, vault)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use upriv_core::folder_list::session::Member;

    #[test]
    fn a_folder_choice_for_this_run_is_read_set_or_cleared() {
        let set = |params: Value| serde_json::from_value::<FolderSessionParams>(params).unwrap();
        let pick = |choice: Member, path: Option<&str>| {
            let path = path.map(str::to_owned);
            Some(Some(Pick { choice, path }))
        };
        let list = "backup_folder";
        assert_eq!(set(json!({ "list": list })).set, None);
        assert_eq!(set(json!({ "list": list, "set": null })).set, Some(None));
        assert_eq!(
            set(json!({ "list": list, "set": { "choice": 2, "path": "/two" } })).set,
            pick(Member::Row(2), Some("/two"))
        );
        assert_eq!(
            set(json!({ "list": list, "set": { "choice": "default", "path": null } })).set,
            pick(Member::Fixed("default".into()), None)
        );
    }
}
