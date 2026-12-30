//! The events the assistant sends to the pane.
//!
//! The frontend listens for these and renders them. They are the only way
//! anything about the assistant reaches the renderer.

use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

static HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// What a test listens with, when there is no window to send to.
type Sink = Box<dyn Fn(&str, &Value) + Send + Sync>;
static SINKS: OnceLock<Mutex<Vec<Sink>>> = OnceLock::new();

pub fn set_handle(handle: AppHandle) {
    let _ = HANDLE.set(handle);
}

/// Hears everything the assistant sends, by name and payload. The app sends it
/// to the window; a test, which has no window, listens this way. Every test that
/// listens hears everything, so one test's assistant does not hide another's.
pub fn listen(sink: impl Fn(&str, &Value) + Send + Sync + 'static) {
    SINKS.get_or_init(|| Mutex::new(Vec::new())).lock().unwrap().push(Box::new(sink));
}

fn emit(name: &str, payload: Value) {
    if let Some(handle) = HANDLE.get() {
        let _ = handle.emit(name, payload);
        return;
    }
    if let Ok(sinks) = SINKS.get_or_init(|| Mutex::new(Vec::new())).lock() {
        for sink in sinks.iter() {
            sink(name, &payload);
        }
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

/// The turn was stopped: what it was waiting for is dropped, and nothing more comes of it.
pub fn emit_aborted(request_id: &str) {
    emit("agent://aborted", json!({ "requestId": request_id }));
}

/// Something went wrong.
pub fn emit_error(request_id: &str, message: &str) {
    emit_error_kind(request_id, message, "unknown");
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
pub fn emit_status(status: &impl Serialize) {
    emit("agent://status", serde_json::to_value(status).unwrap_or(Value::Null));
}

/// Something went wrong, with what kind of thing it was.
pub fn emit_error_kind(request_id: &str, message: &str, kind: &str) {
    emit("agent://error", json!({ "requestId": request_id, "message": message, "kind": kind }));
}

/// The assistant asked the user something.
pub fn emit_question(call_id: &str, question: &str, options: &[String]) {
    emit(
        "agent://question",
        json!({ "callId": call_id, "question": question, "options": options }),
    );
}

/// The conversation changed: a new one, or one that was opened.
pub fn emit_session(id: &str, messages: &[Value]) {
    emit("agent://session", json!({ "id": id, "messages": messages }));
}
