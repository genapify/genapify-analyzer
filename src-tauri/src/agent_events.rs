//! The events the assistant sends to the pane.
//!
//! The frontend listens for these and renders them. They are the only way
//! anything about the assistant reaches the renderer.

use std::sync::OnceLock;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

static HANDLE: OnceLock<AppHandle> = OnceLock::new();

pub fn set_handle(handle: AppHandle) {
    let _ = HANDLE.set(handle);
}

fn emit(name: &str, payload: Value) {
    if let Some(handle) = HANDLE.get() {
        let _ = handle.emit(name, payload);
    }
}

/// A piece of the assistant's answer.
pub fn emit_delta(request_id: &str, text: &str) {
    emit("agent://delta", json!({ "requestId": request_id, "text": text }));
}

/// The turn is over.
pub fn emit_done(request_id: &str) {
    emit("agent://done", json!({ "requestId": request_id }));
}

/// Something went wrong.
pub fn emit_error(request_id: &str, message: &str) {
    emit("agent://error", json!({ "requestId": request_id, "message": message }));
}

/// A tool is waiting for the user to allow it.
pub fn emit_approval(call_id: &str, name: &str, arguments: &Value, preview: &str) {
    emit(
        "agent://approval",
        json!({ "callId": call_id, "name": name, "arguments": arguments, "preview": preview }),
    );
}

/// A tool started, finished or failed.
pub fn emit_tool(request_id: &str, call_id: &str, name: &str, status: &str) {
    emit(
        "agent://tool",
        json!({ "requestId": request_id, "callId": call_id, "name": name, "status": status }),
    );
}

/// The assistant's health changed.
pub fn emit_status(status: Value) {
    emit("agent://status", status);
}
