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

pub fn handle_request(id: u64, method: String, params: Value) -> WireOut {
    let mut response = handle_rpc(RpcRequest { method, params });
    WireOut::Response {
        id,
        ok: response.ok,
        result: response.result.take(),
        error: response.error.take(),
    }
}
