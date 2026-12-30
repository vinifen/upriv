//! This device's identity: what the UI shows of it, and the identity a phone
//! passes from its platform module when that module starts. Also the device
//! nicknames of the data folder in use, and how a path of this device is kept.

use serde::Deserialize;
use serde_json::{json, Value};

use super::{err, ok, RpcResponse};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeviceIdentityParams {
    /// The OS machine ID source (`ANDROID_ID`). Empty leaves the device unknown.
    machine_id: String,
}

/// Only the derived identifier and system family leave core.
pub(super) fn info() -> RpcResponse {
    let device = upriv_core::this_device();
    ok(json!({
        "id": device.id,
        "system": device.system,
    }))
}

/// `device_identity_set` (phones): set once by the platform module before
/// anything else runs. A desktop reads its own identity and refuses it.
pub(super) fn identity_set(params: Value) -> RpcResponse {
    let parsed: DeviceIdentityParams = match serde_json::from_value(params) {
        Ok(value) => value,
        Err(error) => return err("invalid_request", error.to_string()),
    };
    if !upriv_core::set_platform_identity(&parsed.machine_id) {
        return err(
            "invalid_request",
            "only a phone sets its device identity".into(),
        );
    }
    ok(json!(null))
}

/// `device_rename`: a nickname in the registry of the data folder in use.
/// Answers the registry as saved.
pub(super) fn rename(params: Value) -> RpcResponse {
    let edit = match serde_json::from_value(params) {
        Ok(v) => v,
        Err(_) => return err("invalid_request", "invalid device edit".into()),
    };
    let root = match super::require_data_folder() {
        Ok(r) => r,
        Err(e) => return e,
    };
    match upriv_core::settings::app_settings::rename_device(&root, edit) {
        Ok(devices) => ok(json!(devices)),
        Err(e) => super::map_core_err(e),
    }
}

/// `folder_path_preview`: a path of this device as it resolves here and as a
/// file would keep it, each null when unknown. Nothing on disk is touched.
pub(super) fn preview(params: Value) -> RpcResponse {
    use upriv_core::paths::stored::{expand_here, stored_here};
    let Some(path) = params.get("path").and_then(Value::as_str).map(str::trim) else {
        return err("invalid_request", "path required".into());
    };
    let resolved = expand_here(path)
        .filter(|p| std::path::Path::new(p).is_absolute() || upriv_core::paths::is_content_uri(p));
    let stored = resolved.as_deref().and_then(|s| stored_here(s).ok());
    ok(json!({"resolved":resolved,"stored":stored}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_names_this_device_by_its_derived_id() {
        let response = info();
        let result = response.result.expect("result");
        let device = upriv_core::this_device();
        assert_eq!(
            result.get("id").and_then(Value::as_str),
            device.id.as_ref().map(|id| id.as_str())
        );
        assert_eq!(
            result.get("system").and_then(Value::as_str),
            Some(upriv_core::DeviceSystem::current().as_str())
        );
        // No name of the computer leaves core.
        assert_eq!(result.as_object().map(|body| body.len()), Some(2));
    }

    #[test]
    fn a_desktop_refuses_an_identity_from_outside() {
        let response = identity_set(json!({ "machineId": "abc" }));
        assert_eq!(response.error.expect("error").code, "invalid_request");
    }
}
