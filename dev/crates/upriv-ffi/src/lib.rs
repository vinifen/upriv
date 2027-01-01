//! Mobile FFI — same RPC surface as `upriv-daemon`, in-process via UniFFI.
//!
//! Kotlin/Swift bindings are generated from this crate (`uniffi-bindgen --library`).
//! React Native loads `libupriv_ffi.so` (Android) or the staticlib (iOS).

uniffi::setup_scaffolding!();

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Once;

use upriv_rpc::{handle_rpc, RpcErrorBody, RpcRequest, RpcResponse};
use zeroize::Zeroizing;

fn install_panic_hook() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            upriv_core::session::note_panic(info.location());
            eprintln!("[upriv-ffi] panic: {info}");
        }));
    });
}

fn internal_error_envelope() -> String {
    r#"{"ok":false,"error":{"code":"internal_error","message":"internal error while handling request"}}"#
        .to_string()
}

/// Product version string (from repo-root `VERSION`).
#[uniffi::export]
pub fn app_version() -> String {
    upriv_core::app_version().to_string()
}

/**
 * Pin app home + distribution before CORE RPCs (Android/iOS have no HOME/XDG).
 *
 * Mirrors Electron setting `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` / `UPRIV_DISTRIBUTION`.
 * Idempotent — later calls with the same values are fine.
 */
#[uniffi::export]
pub fn configure_runtime(app_home: String, distribution: String) {
    install_panic_hook();
    let home = app_home.trim();
    if !home.is_empty() {
        // SAFETY: called once from the RN module before concurrent RPC use.
        unsafe {
            std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home);
        }
    }
    let dist = distribution.trim();
    if !dist.is_empty() {
        unsafe {
            std::env::set_var("UPRIV_DISTRIBUTION", dist);
        }
    }
    let _ = upriv_core::init_app_distribution();
}

/**
 * Dispatch one CORE RPC method.
 *
 * `params_json` must be a JSON value (object or `null`/`{}`).
 * Returns the same envelope as the daemon: `{ "ok": true, "result": ... }`
 * or `{ "ok": false, "error": { "code", "message", "details?" } }`.
 */
#[uniffi::export]
pub fn invoke(method: String, params_json: String) -> String {
    invoke_sent(method, params_json, give_ups())
}

/// The mark of a call the app sends now, for [`invoke_sent`].
#[uniffi::export]
pub fn give_ups() -> u64 {
    upriv_core::give_ups()
}

/// [`invoke`] for a call that waited in its lane, sent at the mark `sent`
/// ([`give_ups`]).
#[uniffi::export]
pub fn invoke_sent(method: String, params_json: String, sent: u64) -> String {
    install_panic_hook();
    // Params carry passwords and file bytes; wipe the raw JSON once parsed.
    let params_json = Zeroizing::new(params_json);
    let params = if params_json.trim().is_empty() {
        serde_json::Value::Object(serde_json::Map::new())
    } else {
        match serde_json::from_str(&params_json) {
            Ok(value) => value,
            Err(error) => {
                return serde_json::to_string(&serde_json::json!({
                    "ok": false,
                    "error": {
                        "code": "invalid_request",
                        "message": format!("invalid params JSON: {error}"),
                    }
                }))
                .unwrap_or_else(|_| {
                    r#"{"ok":false,"error":{"code":"invalid_request","message":"invalid params"}}"#
                        .to_string()
                });
            }
        }
    };

    drop(params_json);
    let name = method.clone();
    let mut response = catch_unwind(AssertUnwindSafe(|| {
        handle_rpc(RpcRequest {
            method,
            params,
            sent,
        })
    }))
    .unwrap_or_else(|_| {
        upriv_core::session::log_request_panic(&name);
        RpcResponse {
            ok: false,
            result: None,
            error: Some(RpcErrorBody {
                code: "internal_error".into(),
                message: "internal error while handling request".into(),
                details: None,
            }),
        }
    });
    let serialized = serde_json::to_string(&response).unwrap_or_else(|_| internal_error_envelope());
    response.zeroize_result();
    serialized
}

/// Vault I/O for a user-chosen Android data folder.
///
/// `dispatch` returns JSON. Failures are `{"ok":false,...}`, not thrown.
#[uniffi::export(callback_interface)]
pub trait SafFsCallback: Send + Sync {
    fn dispatch(&self, op: String, payload: String) -> String;
}

struct SafFsAdapter(Box<dyn SafFsCallback>);

impl upriv_core::host_fs::SafBridge for SafFsAdapter {
    fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
        Ok(self.0.dispatch(op.to_owned(), payload.to_owned()))
    }
}

/// Mount `/upriv-saf-root` onto the storage-access tree `callback` addresses.
#[uniffi::export]
pub fn mount_saf_fs(callback: Box<dyn SafFsCallback>) {
    install_panic_hook();
    upriv_core::host_fs::mount_bridge(std::sync::Arc::new(SafFsAdapter(callback)));
}

/// Pending workers keep the corresponding storage-access grant and binding.
#[uniffi::export]
pub fn saf_cleanup_pending(tree_uri: Option<String>) -> bool {
    upriv_core::vault::saf_cleanup_pending(tree_uri.as_deref())
}

/// Drop the mounted storage-access data folder.
#[uniffi::export]
pub fn unmount_saf_fs() {
    upriv_core::host_fs::unmount();
}

/// Mount another storage-access tree the person picked (a row of a folder
/// list, an export's folder) at its own root, and return that root. Only
/// registers the bridge: no I/O. The data folder mount is left as it is.
#[uniffi::export]
pub fn mount_saf_tree_fs(tree_uri: String, callback: Box<dyn SafFsCallback>) -> String {
    install_panic_hook();
    upriv_core::host_fs::mount_tree(&tree_uri, std::sync::Arc::new(SafFsAdapter(callback)))
        .to_string_lossy()
        .into_owned()
}

/// Drop the tree `tree_uri`. Later I/O under its root fails.
#[uniffi::export]
pub fn unmount_saf_tree_fs(tree_uri: String) {
    upriv_core::host_fs::unmount_tree(&tree_uri);
}

/// The trees mounted now, so the platform module can drop those nothing names.
#[uniffi::export]
pub fn mounted_saf_trees() -> Vec<String> {
    upriv_core::host_fs::mounted_trees()
}

/// The phone's sensitive clipboard, in Kotlin: the bridge of upriv-core's
/// `clipboard` for the copies a vault's file manager makes.
///
/// `write_sensitive` puts the text on the clipboard with the sensitive mark,
/// beside a random id, and returns that id; empty when the write failed.
/// `clear_if_current` clears the clipboard while the clip in place carries
/// that id, and says whether it did. Neither throws.
#[uniffi::export(callback_interface)]
pub trait ClipboardCallback: Send + Sync {
    fn write_sensitive(&self, text: String) -> String;
    fn clear_if_current(&self, mark: String) -> bool;
}

struct ClipboardAdapter(Box<dyn ClipboardCallback>);

impl upriv_core::clipboard::ClipboardBridge for ClipboardAdapter {
    fn write_sensitive(&self, text: &str) -> std::io::Result<upriv_core::clipboard::ClipMark> {
        let id = self.0.write_sensitive(text.to_owned());
        if id.is_empty() {
            return Err(std::io::Error::other("the clipboard took no copy"));
        }
        Ok(upriv_core::clipboard::ClipMark::new(id.into_bytes()))
    }

    fn clear_if_current(&self, mark: &upriv_core::clipboard::ClipMark) -> std::io::Result<bool> {
        let id = String::from_utf8_lossy(mark.as_bytes()).into_owned();
        Ok(self.0.clear_if_current(id))
    }
}

/// Send the copies of every vault's file manager to `callback`.
#[uniffi::export]
pub fn set_clipboard(callback: Box<dyn ClipboardCallback>) {
    install_panic_hook();
    upriv_core::clipboard::set_bridge(std::sync::Arc::new(ClipboardAdapter(callback)));
}

/// True when the mounted folder can store a vault file (write + exclusive lock).
#[uniffi::export]
pub fn probe_saf_fs() -> bool {
    install_panic_hook();
    upriv_core::host_fs::probe_mounted().is_ok()
}

/// Stream one Android content file into the open vault, under `name` made
/// portable in the folder `parent_path` or the first free name there, as the
/// job `job` (`job_stop` stops it).
///
/// `fd` is owned by this call (`ParcelFileDescriptor.detachFd`). Returns the
/// same JSON envelope as [`invoke`], whose result is `{ path }`, the path the
/// file took.
#[uniffi::export]
pub fn import_content_fd(
    vault_id: String,
    parent_path: String,
    name: String,
    fd: i32,
    job: String,
) -> String {
    install_panic_hook();
    let response = catch_unwind(AssertUnwindSafe(|| {
        upriv_rpc::ingest_content_fd(&vault_id, &parent_path, &name, fd, &job)
    }))
    .unwrap_or_else(|_| {
        upriv_core::session::log_request_panic("import_content_fd");
        RpcResponse {
            ok: false,
            result: None,
            error: Some(RpcErrorBody {
                code: "internal_error".into(),
                message: "internal error while handling request".into(),
                details: None,
            }),
        }
    });
    serde_json::to_string(&response).unwrap_or_else(|_| internal_error_envelope())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_version_non_empty() {
        assert!(!app_version().is_empty());
    }

    #[test]
    fn invoke_app_version_ok() {
        let raw = invoke("app_version".into(), "{}".into());
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["ok"], true);
        assert!(!value["result"]["version"].as_str().unwrap().is_empty());
    }

    #[test]
    fn invoke_unknown_method() {
        let raw = invoke("nope".into(), "{}".into());
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "unknown_method");
    }

    #[test]
    fn invoke_invalid_params_json() {
        let raw = invoke("app_version".into(), "{".into());
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "invalid_request");
    }
}
