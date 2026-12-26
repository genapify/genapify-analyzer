//! The agent sidecar: one process that runs pi's agent loop.
//!
//! The sidecar holds the model and the conversation. It has no tools of its
//! own: every tool call comes here, is checked, and is run by the backend.
//! Writes wait for the user to approve them.
//!
//! The sidecar is a separate process on purpose. If it crashes, hangs or runs
//! out of memory, the notebook keeps working; the pane says the assistant
//! stopped and offers to start it again.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::oneshot;

use crate::session::AppState;

/// How long the assistant waits for the user to approve a write.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);

/// How the assistant is set up. Stored in the app's settings file.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentSettings {
    pub provider: String,
    pub model: String,
    pub thinking_level: String,
    /// "ask-all", "ask-writes" or "allow".
    pub permission: String,
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            provider: "anthropic".to_string(),
            model: "claude-sonnet-5-6".to_string(),
            thinking_level: "medium".to_string(),
            // Every operation is permitted by the user unless they say otherwise.
            permission: "ask-all".to_string(),
        }
    }
}

/// Something the user pointed at, so the assistant knows what they mean.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentAttachment {
    /// "cell", "cells", "table" or "notebook".
    pub kind: String,
    /// The thing itself, so the assistant can ask the backend about it.
    pub id: String,
    /// What the user is told they pointed at.
    pub label: String,
}

/// A model the assistant can be pointed at.
#[derive(Clone, Debug, Serialize)]
pub struct AgentModel {
    pub id: String,
    pub name: String,
    pub context_window: u64,
    pub max_tokens: u64,
}

/// What the pane needs to know about the assistant.
#[derive(Clone, Debug, Default, Serialize)]
pub struct AgentStatus {
    /// "stopped", "starting", "online" or "error".
    pub state: String,
    pub error: Option<String>,
    pub node: Option<String>,
    pub models: Vec<AgentModel>,
    /// Whether a turn is in flight.
    pub busy: bool,
}

/// What a tool call turned into.
struct ToolReply {
    ok: bool,
    content: String,
    error: Option<String>,
    details: Value,
}

struct Inner {
    child: Child,
    stdin: ChildStdin,
}

pub struct AgentSidecar {
    state: Arc<AppState>,
    inner: Mutex<Option<Inner>>,
    /// Writes waiting for the user, by call id.
    approvals: Arc<AsyncMutex<HashMap<String, oneshot::Sender<bool>>>>,
    status: Arc<Mutex<AgentStatus>>,
    /// How much the user has to be asked about before a tool runs.
    permission: Mutex<String>,
    /// Counts the sidecars started, so that the reader of an old one leaves
    /// the work of the new one alone.
    generation: Arc<AtomicU64>,
}

impl AgentSidecar {
    pub fn new(state: Arc<AppState>) -> Arc<Self> {
        Arc::new(Self {
            state,
            inner: Mutex::new(None),
            approvals: Arc::new(AsyncMutex::new(HashMap::new())),
            status: Arc::new(Mutex::new(AgentStatus { state: "stopped".to_string(), ..Default::default() })),
            permission: Mutex::new("ask-all".to_string()),
            generation: Arc::new(AtomicU64::new(0)),
        })
    }

    pub fn status(&self) -> AgentStatus {
        self.status.lock().unwrap().clone()
    }

    /// Sets how much the user has to be asked about before a tool runs.
    pub fn set_permission(&self, mode: &str) {
        *self.permission.lock().unwrap() = mode.to_string();
    }

    fn permission(&self) -> String {
        self.permission.lock().unwrap().clone()
    }

    /// Starts the sidecar and waits for it to say it is ready.
    pub fn start(self: &Arc<Self>, script: &PathBuf, node: &str) -> Result<(), String> {
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let current = self.generation.clone();
        self.shutdown();
        self.set_status(|status| {
            status.state = "starting".to_string();
            status.error = None;
        });

        // The sidecar gets a clean environment: it inherits nothing from the
        // app, and the key is handed over per turn instead.
        let mut command = Command::new(node);
        command
            .arg(script)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("NODE_ENV", "production");
        // The one thing that passes through: a scripted provider, for tests.
        if let Ok(script) = std::env::var("ANALYZER_AGENT_FAUX") {
            command.env("ANALYZER_AGENT_FAUX", script);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot start {node}: {e}"))?;
        let stdin = child.stdin.take().ok_or("the assistant has no stdin")?;
        let stdout = child.stdout.take().ok_or("the assistant has no stdout")?;
        let stderr = child.stderr.take().ok_or("the assistant has no stderr")?;
        *self.inner.lock().unwrap() = Some(Inner { child, stdin });

        let approvals = self.approvals.clone();
        let status = self.status.clone();
        let app_state = self.state.clone();
        let agent = self.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    if !line.trim().is_empty() {
                        eprintln!("[agent] {line}");
                    }
                    continue;
                };
                if msg.get("type").and_then(|v| v.as_str()) == Some("ready") {
                    if let Some(models) = msg.get("models").and_then(|v| v.as_array()) {
                        let models = models
                            .iter()
                            .map(|m| AgentModel {
                                id: m.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                                name: m.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                                context_window: m.get("contextWindow").and_then(|v| v.as_u64()).unwrap_or(0),
                                max_tokens: m.get("maxTokens").and_then(|v| v.as_u64()).unwrap_or(0),
                            })
                            .collect();
                        status.lock().unwrap().models = models;
                    }
                    status.lock().unwrap().node = msg.get("node").and_then(|v| v.as_str()).map(str::to_string);
                    status.lock().unwrap().state = "online".to_string();
                    status.lock().unwrap().error = None;
                    let _ = ready_tx.send(Ok(()));
                }
                handle(&agent, msg, &app_state, &approvals);
            }
            // It stopped before it was ready.
            let _ = ready_tx.send(Err("the assistant stopped before it was ready".to_string()));
            if current.load(Ordering::SeqCst) != generation {
                return;
            }
            status.lock().unwrap().state = "error".to_string();
            status.lock().unwrap().error = Some("the assistant stopped".to_string());
            status.lock().unwrap().busy = false;
            // Release anything that was waiting on it.
            if let Ok(mut pending) = approvals.try_lock() {
                pending.clear();
            }
        });
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[agent] {line}");
            }
        });

        match ready_rx.recv_timeout(Duration::from_secs(30)) {
            Ok(result) => result,
            Err(_) => Err("the assistant did not start".to_string()),
        }
    }

    /// Points the assistant at a model, and hands it the key for this turn.
    pub fn configure(&self, settings: &AgentSettings, api_key: Option<String>) -> Result<(), String> {
        self.send(&json!({
            "type": "configure",
            "provider": settings.provider,
            "model": settings.model,
            "apiKey": api_key,
            "thinkingLevel": settings.thinking_level,
        }))
    }

    /// Sends the tool catalogue. The sidecar holds no tools of its own.
    pub fn send_catalogue(&self) -> Result<(), String> {
        self.send(&json!({ "type": "catalogue", "tools": crate::agent_tools::catalog() }))
    }

    /// Starts a turn.
    pub fn prompt(&self, request_id: &str, text: &str, context: &str) -> Result<(), String> {
        self.set_status(|status| status.busy = true);
        self.send(&json!({
            "type": "prompt",
            "requestId": request_id,
            "text": text,
            "context": context,
        }))
    }

    /// The user's answer to a write that is waiting for approval.
    pub async fn approve(&self, call_id: &str, approved: bool) -> Result<(), String> {
        let tx = self.approvals.lock().await.remove(call_id);
        match tx {
            Some(tx) => {
                let _ = tx.send(approved);
                Ok(())
            }
            None => Err("that request is no longer waiting for an answer".to_string()),
        }
    }

    /// Stops the turn in flight.
    pub fn abort(&self) -> Result<(), String> {
        self.send(&json!({ "type": "abort" }))
    }

    /// Interrupts the turn with a new instruction.
    pub fn steer(&self, text: &str) -> Result<(), String> {
        self.send(&json!({ "type": "steer", "text": text }))
    }

    /// Clears the conversation.
    pub fn reset(&self) -> Result<(), String> {
        self.send(&json!({ "type": "reset" }))
    }

    pub fn shutdown(&self) {
        let Some(mut inner) = self.inner.lock().unwrap().take() else { return };
        let _ = inner.send(&json!({ "type": "reset" }));
        for _ in 0..20 {
            match inner.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = inner.child.kill();
    }

    fn send(&self, msg: &Value) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap();
        let inner = guard.as_mut().ok_or("the assistant is not running")?;
        inner.send(msg)
    }

    fn set_status(&self, change: impl FnOnce(&mut AgentStatus)) {
        let mut status = self.status.lock().unwrap();
        change(&mut status);
    }
}

impl Drop for AgentSidecar {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Inner {
    fn send(&mut self, msg: &Value) -> Result<(), String> {
        serde_json::to_writer(&mut self.stdin, msg).map_err(|e| e.to_string())?;
        self.stdin.write_all(b"\n").map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())
    }
}

/// Deals with one message from the sidecar.
fn handle(
    agent: &Arc<AgentSidecar>,
    msg: Value,
    app_state: &Arc<AppState>,
    approvals: &Arc<AsyncMutex<HashMap<String, oneshot::Sender<bool>>>>,
) {
    let kind = msg.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
    match kind.as_str() {
        "delta" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let text = msg.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
            crate::agent_events::emit_delta(&request_id, &text);
        }
        "tool_call" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let call_id = msg.get("callId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = msg.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let arguments = msg.get("arguments").cloned().unwrap_or(json!({}));
            let approvals = approvals.clone();
            let app_state = app_state.clone();
            let agent = agent.clone();
            crate::agent_events::emit_tool(&request_id, &call_id, &name, "running");
            tauri::async_runtime::spawn(async move {
                let reply = run_tool(&agent, &app_state, &name, &arguments, &approvals).await;
                let status = if reply.ok { "done" } else { "failed" };
                crate::agent_events::emit_tool(&request_id, &call_id, &name, status);
                // The sidecar is waiting for this before it can go on.
                let _ = agent.send(&json!({
                    "type": "tool_result",
                    "requestId": request_id,
                    "callId": call_id,
                    "ok": reply.ok,
                    "content": reply.content,
                    "error": reply.error,
                    "details": reply.details,
                }));
            });
        }
        "done" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            crate::agent_events::emit_done(&request_id);
        }
        "error" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let message = msg.get("message").and_then(|v| v.as_str()).unwrap_or("the assistant failed").to_string();
            crate::agent_events::emit_error(&request_id, &message);
        }
        _ => {}
    }
}

/// Runs a tool, asking the user first when it changes anything.
async fn run_tool(
    agent: &Arc<AgentSidecar>,
    app_state: &Arc<AppState>,
    name: &str,
    arguments: &Value,
    approvals: &Arc<AsyncMutex<HashMap<String, oneshot::Sender<bool>>>>,
) -> ToolReply {
    let Some(spec) = crate::agent_tools::find(name) else {
        return ToolReply {
            ok: false,
            content: String::new(),
            error: Some(format!("there is no tool called {name}")),
            details: Value::Null,
        };
    };

    let permission = agent.permission();
    if crate::agent_tools::needs_approval(spec, &permission) {
        let call_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        approvals.lock().await.insert(call_id.clone(), tx);
        let preview = crate::agent_tools::preview(app_state, name, arguments);
        crate::agent_events::emit_approval(&call_id, name, arguments, &preview);
        let approved = match tokio::time::timeout(APPROVAL_TIMEOUT, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => false,
            Err(_) => {
                approvals.lock().await.remove(&call_id);
                return ToolReply {
                    ok: false,
                    content: String::new(),
                    error: Some("no answer came, so nothing was changed".to_string()),
                    details: Value::Null,
                };
            }
        };
        approvals.lock().await.remove(&call_id);
        if !approved {
            return ToolReply {
                ok: false,
                content: String::new(),
                error: Some("the user did not allow that change, so it was not made".to_string()),
                details: Value::Null,
            };
        }
    }

    match crate::agent_tools::run(app_state, name, arguments).await {
        Ok((content, details)) => ToolReply { ok: true, content, error: None, details },
        Err(error) => ToolReply { ok: false, content: String::new(), error: Some(error), details: Value::Null },
    }
}

/// Where the API keys live in the operating system's keychain.
const KEYCHAIN_SERVICE: &str = "analyzer";

/// Stores the API key for a provider in the operating system's keychain.
pub fn set_key(provider: &str, key: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider)
        .and_then(|entry| entry.set_password(key))
        .map_err(|e| e.to_string())
}

/// Whether there is a key for a provider.
pub fn has_key(provider: &str) -> bool {
    get_key(provider).is_some()
}

/// Reads the API key for a provider, if there is one.
pub fn get_key(provider: &str) -> Option<String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider).ok().and_then(|entry| entry.get_password().ok())
}

/// Forgets the API key for a provider.
pub fn delete_key(provider: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider)
        .and_then(|entry| entry.delete_credential())
        .map_err(|e| e.to_string())
}

/// The file the sidecar runs. It ships with the app and is built from `agent/`.
pub fn script_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ANALYZER_AGENT_SCRIPT") {
        return Some(PathBuf::from(path));
    }
    let exe = std::env::current_exe().ok()?;
    exe.ancestors()
        .skip(1)
        .take(8)
        .map(|dir| dir.join("agent").join("dist").join("agent.js"))
        .find(|path| path.is_file())
}

/// The node the sidecar runs on.
pub fn node_path() -> String {
    std::env::var("ANALYZER_NODE").unwrap_or_else(|_| "node".to_string())
}
