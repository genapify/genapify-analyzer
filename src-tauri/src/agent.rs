//! The agent sidecar: one process that runs pi's agent loop.
//!
//! The sidecar holds the model and the conversation. It has no tools of its
//! own: every tool call comes here, is checked, and is run by the backend.
//! Nothing runs until the user permits it.
//!
//! The sidecar is a separate process on purpose. If it crashes, hangs or runs
//! out of memory, the notebook keeps working; the pane says the assistant
//! stopped and offers to start it again.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::session::AppState;

/// How long the assistant waits for the user to answer.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(300);
/// How many operations one turn may take before it is stopped.
const MAX_TOOL_CALLS: u32 = 40;
/// How long one turn may run before it is stopped.
const MAX_TURN: Duration = Duration::from_secs(600);
/// How long the sidecar may go without a word before it is stopped.
const WATCHDOG_AFTER: Duration = Duration::from_secs(20);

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

/// Which tools are turned off for the project that is open.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentPolicy {
    pub disabled: Vec<String>,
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

/// A conversation that was had in this project.
#[derive(Clone, Debug, Serialize)]
pub struct AgentSession {
    pub id: String,
    pub title: String,
    /// When it was last written to, in seconds since 1970.
    pub updated: u64,
    pub messages: usize,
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
    /// The names of the environment variables the sidecar was started with.
    /// Their values never leave the process.
    pub env: Vec<String>,
}

/// What a tool call turned into.
struct ToolReply {
    ok: bool,
    content: String,
    error: Option<String>,
    details: Value,
}

/// What the user sent back while a tool was waiting.
enum Reply {
    /// The user allowed or refused an operation.
    Decision(bool),
    /// The user answered a question.
    Answer(String),
}

/// The turn in flight.
struct Turn {
    request_id: String,
    calls: u32,
}

/// Something that is waiting for the user, by call id.
struct Pending {
    /// The turn it belongs to, so that an answer to a turn that has been stopped is refused.
    request_id: String,
    tx: oneshot::Sender<Reply>,
}

struct Inner {
    child: Child,
    stdin: ChildStdin,
}

pub struct AgentSidecar {
    state: Arc<AppState>,
    /// The app's own folder, where the assistant's sessions and log live.
    data_dir: PathBuf,
    inner: Mutex<Option<Inner>>,
    /// Operations and questions waiting for the user, by call id.
    pending: Arc<Mutex<HashMap<String, Pending>>>,
    status: Arc<Mutex<AgentStatus>>,
    /// How much the user has to be asked about before a tool runs.
    permission: Mutex<String>,
    /// The tools that are turned off for this project.
    disabled: Mutex<HashSet<String>>,
    /// The folder the sidecar was last pointed at.
    project: Mutex<Option<String>>,
    /// The conversation in use, when one has been started.
    session: Mutex<Option<String>>,
    /// The turn in flight, if there is one.
    turn: Arc<Mutex<Option<Turn>>>,
    /// When the sidecar last said anything.
    last_seen: Arc<Mutex<Instant>>,
    /// Counts the sidecars started, so that the reader of an old one leaves
    /// the work of the new one alone.
    generation: Arc<AtomicU64>,
}

impl AgentSidecar {
    pub fn new(state: Arc<AppState>, data_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            state,
            data_dir,
            inner: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            status: Arc::new(Mutex::new(AgentStatus { state: "stopped".to_string(), ..Default::default() })),
            permission: Mutex::new("ask-all".to_string()),
            disabled: Mutex::new(HashSet::new()),
            project: Mutex::new(None),
            session: Mutex::new(None),
            turn: Arc::new(Mutex::new(None)),
            last_seen: Arc::new(Mutex::new(Instant::now())),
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

    fn disabled(&self) -> Vec<String> {
        self.disabled.lock().unwrap().iter().cloned().collect()
    }

    /// The process id of the sidecar, when it is running.
    pub fn pid(&self) -> Option<u32> {
        self.inner.lock().unwrap().as_ref().map(|inner| inner.child.id())
    }

    /// The folder that holds what the assistant keeps for a project: its
    /// sessions and which of its tools are turned off. Each account has its own.
    fn project_dir(&self, project: &str) -> PathBuf {
        let scope = match crate::accounts::current() {
            Some(session) => format!("{}/{project}", session.account.id),
            None => project.to_string(),
        };
        self.data_dir.join("agent").join(project_key(&scope))
    }

    /// The project that is open.
    fn open_project(&self) -> Option<String> {
        self.state.ws.lock().unwrap().project.as_ref().map(|project| project.path.clone())
    }

    /// Points the sidecar at the project that is open, and loads what it keeps for it.
    pub fn use_project(&self) -> Result<(), String> {
        let Some(project) = self.open_project() else { return Ok(()) };
        let dir = self.project_dir(&project).to_string_lossy().to_string();
        let changed = self.project.lock().unwrap().as_deref() != Some(dir.as_str());
        if changed {
            // Whatever the assistant was doing was for the project, or the account, that is gone.
            self.abort();
            *self.project.lock().unwrap() = Some(dir);
            let policy = self.policy();
            *self.disabled.lock().unwrap() = policy.disabled.into_iter().collect();
            // A different project, or a different account, means a different conversation.
            *self.session.lock().unwrap() = None;
            let _ = self.send(&json!({ "type": "session", "action": "new" }));
            crate::agent_events::emit_session("", &[]);
        }
        Ok(())
    }

    // ---- What the assistant keeps for a project ----

    /// Which tools are turned off for the project that is open.
    pub fn policy(&self) -> AgentPolicy {
        let Some(project) = self.open_project() else { return AgentPolicy::default() };
        std::fs::read_to_string(self.project_dir(&project).join("policy.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// Turns tools on or off for the project that is open.
    pub fn set_policy(&self, policy: AgentPolicy) -> Result<(), String> {
        let known: Vec<String> = crate::agent_tools::all().iter().map(|spec| spec.name.to_string()).collect();
        let disabled: HashSet<String> = policy.disabled.into_iter().filter(|name| known.contains(name)).collect();
        *self.disabled.lock().unwrap() = disabled.clone();
        let Some(project) = self.open_project() else { return Ok(()) };
        let dir = self.project_dir(&project);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let sorted: Vec<&String> = {
            let mut names: Vec<&String> = disabled.iter().collect();
            names.sort();
            names
        };
        let text = serde_json::to_string_pretty(&json!({ "disabled": sorted })).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("policy.json"), text).map_err(|e| e.to_string())
    }

    /// The conversations that were had in the project that is open, newest first.
    pub fn sessions(&self) -> Vec<AgentSession> {
        let Some(project) = self.open_project() else { return Vec::new() };
        let Ok(entries) = std::fs::read_dir(self.project_dir(&project)) else { return Vec::new() };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|extension| extension.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let mut lines = text.lines();
            let Some(header) = lines.next().and_then(|line| serde_json::from_str::<Value>(line).ok()) else { continue };
            let id = header["id"].as_str().unwrap_or_default().to_string();
            if !is_session_id(&id) {
                continue;
            }
            let mut title = String::new();
            let mut messages = 0;
            for line in lines {
                let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
                if entry["type"] != "message" {
                    continue;
                }
                messages += 1;
                if title.is_empty() && entry["message"]["role"] == "user" {
                    title = message_text(&entry["message"]["content"]);
                }
            }
            if messages == 0 {
                // Nothing was ever said in it.
                continue;
            }
            let updated = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|since| since.as_secs())
                .unwrap_or(0);
            out.push(AgentSession { id, title: shorten(&title, 70), updated, messages });
        }
        out.sort_by(|a, b| b.updated.cmp(&a.updated));
        out
    }

    /// The conversation in use, when one has been started.
    pub fn current_session(&self) -> Option<String> {
        self.session.lock().unwrap().clone()
    }

    /// Opens a conversation the assistant had before.
    pub fn open_session(&self, id: &str) -> Result<(), String> {
        if !self.sessions().iter().any(|session| session.id == id) {
            return Err("there is no such conversation".to_string());
        }
        // A turn that is still running belongs to the conversation that is being left.
        self.abort();
        *self.session.lock().unwrap() = Some(id.to_string());
        self.send(&json!({ "type": "session", "action": "open", "id": id }))
    }

    /// Starts a new conversation. Nothing is written until something is said.
    pub fn new_session(&self) -> Result<(), String> {
        self.abort();
        *self.session.lock().unwrap() = None;
        // A sidecar that is not running has no conversation to drop.
        let _ = self.send(&json!({ "type": "session", "action": "new" }));
        Ok(())
    }

    /// Forgets a conversation.
    pub fn delete_session(&self, id: &str) -> Result<(), String> {
        // Only a conversation this project lists can be forgotten, so an id cannot name
        // some other file the user can write to.
        if !self.sessions().iter().any(|session| session.id == id) {
            return Err("there is no such conversation".to_string());
        }
        let Some(project) = self.open_project() else { return Err("no project is open".to_string()) };
        let path = self.project_dir(&project).join(format!("{id}.jsonl"));
        std::fs::remove_file(&path).map_err(|e| format!("cannot forget that conversation: {e}"))?;
        // The conversation in use stays as it is; only the one forgotten is gone.
        if self.session.lock().unwrap().as_deref() == Some(id) {
            self.new_session()?;
            crate::agent_events::emit_session("", &[]);
        }
        Ok(())
    }

    // ---- The sidecar ----

    /// Starts the sidecar and waits for it to say it is ready.
    pub fn start(self: &Arc<Self>, script: &PathBuf, node: &str) -> Result<(), String> {
        // The one thing that passes through from the app's environment: a scripted
        // provider, for tests.
        let faux = std::env::var("ANALYZER_AGENT_FAUX").ok();
        self.start_with(script, node, faux.as_deref())
    }

    /// Starts the sidecar with a scripted provider instead of a model, for tests.
    pub fn start_with(self: &Arc<Self>, script: &PathBuf, node: &str, faux: Option<&str>) -> Result<(), String> {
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
        if let Some(faux) = faux {
            command.env("ANALYZER_AGENT_FAUX", faux);
            // How fast the script is spoken, for tests that need a turn to last.
            if let Ok(rate) = std::env::var("ANALYZER_AGENT_FAUX_TPS") {
                command.env("ANALYZER_AGENT_FAUX_TPS", rate);
            }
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

        let pending = self.pending.clone();
        let status = self.status.clone();
        let turn = self.turn.clone();
        let last_seen = self.last_seen.clone();
        let app_state = self.state.clone();
        let agent = self.clone();
        *self.last_seen.lock().unwrap() = Instant::now();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                *last_seen.lock().unwrap() = Instant::now();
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
                    let env: Vec<String> = msg
                        .get("env")
                        .and_then(|v| v.as_array())
                        .map(|names| names.iter().filter_map(|n| n.as_str().map(str::to_string)).collect())
                        .unwrap_or_default();
                    {
                        let mut status = status.lock().unwrap();
                        status.node = msg.get("node").and_then(|v| v.as_str()).map(str::to_string);
                        eprintln!("[agent] started on {} with {}", status.node.clone().unwrap_or_default(), env.join(", "));
                        status.env = env;
                        status.state = "online".to_string();
                        status.error = None;
                    }
                    let _ = ready_tx.send(Ok(()));
                }
                handle(&agent, msg, &app_state, &pending);
            }
            // It stopped before it was ready.
            let _ = ready_tx.send(Err("the assistant stopped before it was ready".to_string()));
            if current.load(Ordering::SeqCst) != generation {
                return;
            }
            // The assistant is gone. The notebook is not affected; the pane says so.
            {
                let mut status = status.lock().unwrap();
                status.state = "error".to_string();
                status.error = Some("the assistant stopped".to_string());
                status.busy = false;
            }
            *turn.lock().unwrap() = None;
            crate::agent_events::emit_status(&status.lock().unwrap().clone());
            crate::agent_events::emit_error("", "The assistant stopped. The notebook is untouched; start it again when you want it.");
            // Release anything that was waiting on it.
            if let Ok(mut waiting) = pending.lock() {
                waiting.clear();
            }
        });
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[agent] {line}");
            }
        });

        // A sidecar that stops saying it is alive is stuck. It is stopped, and
        // the next message starts a new one.
        let watched = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5));
            if watched.generation.load(Ordering::SeqCst) != generation || watched.status().state != "online" {
                return;
            }
            let silent = watched.last_seen.lock().unwrap().elapsed();
            if silent > WATCHDOG_AFTER {
                eprintln!("[agent] no word for {silent:?}; stopping it");
                watched.stop_process();
            }
        });

        let started = match ready_rx.recv_timeout(Duration::from_secs(30)) {
            Ok(result) => result,
            Err(_) => Err("the assistant did not start".to_string()),
        };
        if let Err(error) = &started {
            self.stop_process();
            self.set_status(|status| {
                status.state = "error".to_string();
                status.error = Some(error.clone());
            });
        }
        started
    }

    /// Points the assistant at a model, hands it the key for this turn, and
    /// tells it where this project's conversations live.
    pub fn configure(&self, settings: &AgentSettings, api_key: Option<String>) -> Result<(), String> {
        let project = self.open_project();
        let dir = project.as_ref().map(|path| self.project_dir(path));
        if let Some(dir) = &dir {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        self.send(&json!({
            "type": "configure",
            "provider": settings.provider,
            "model": settings.model,
            "apiKey": api_key,
            "thinkingLevel": settings.thinking_level,
            "sessionsDir": dir.as_ref().map(|dir| dir.to_string_lossy().to_string()),
            "cwd": project,
        }))
    }

    /// Sends the tools the assistant may use. The sidecar holds none of its own.
    pub fn send_catalogue(&self) -> Result<(), String> {
        self.send(&json!({ "type": "catalogue", "tools": crate::agent_tools::catalog_without(&self.disabled()) }))
    }

    /// Starts a turn.
    pub fn prompt(self: &Arc<Self>, request_id: &str, text: &str, context: &str) -> Result<(), String> {
        if self.turn.lock().unwrap().is_some() {
            return Err("the assistant is still working on the previous message; wait for it to finish, or stop it".to_string());
        }
        *self.turn.lock().unwrap() = Some(Turn { request_id: request_id.to_string(), calls: 0 });
        self.set_status(|status| status.busy = true);
        if let Err(error) = self.send(&json!({
            "type": "prompt",
            "requestId": request_id,
            "text": text,
            "context": context,
        })) {
            // Nothing was started, so nothing is in flight.
            *self.turn.lock().unwrap() = None;
            self.set_status(|status| status.busy = false);
            return Err(error);
        }
        // A turn that runs away is stopped, rather than left to run.
        let agent = self.clone();
        let id = request_id.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(MAX_TURN).await;
            agent.stop_turn(&id, "The assistant has been working for ten minutes and was stopped.");
        });
        Ok(())
    }

    /// The user's answer to an operation that is waiting for permission.
    pub async fn approve(&self, call_id: &str, approved: bool) -> Result<(), String> {
        self.reply(call_id, Reply::Decision(approved)).await
    }

    /// The user's answer to a question.
    pub async fn answer(&self, call_id: &str, text: &str) -> Result<(), String> {
        self.reply(call_id, Reply::Answer(text.to_string())).await
    }

    async fn reply(&self, call_id: &str, reply: Reply) -> Result<(), String> {
        let waiting = self.pending.lock().unwrap().remove(call_id);
        match waiting {
            // A card that is still on screen after its turn was stopped must not run anything.
            Some(waiting) if self.owns(&waiting.request_id) => {
                let _ = waiting.tx.send(reply);
                Ok(())
            }
            _ => Err("that request is no longer waiting for an answer".to_string()),
        }
    }

    /// Whether a request id is the turn in flight. What a turn that is over, or that was
    /// stopped, says is not this turn's business.
    fn owns(&self, request_id: &str) -> bool {
        matches!(&*self.turn.lock().unwrap(), Some(turn) if turn.request_id == request_id)
    }

    /// Stops the turn in flight. Nothing that was waiting for the user is left waiting,
    /// and nothing that arrives late for that turn is passed on.
    pub fn abort(&self) {
        let turn = self.turn.lock().unwrap().take();
        self.set_status(|status| status.busy = false);
        // Dropping what waits for the user answers it with nothing, so a card that is
        // still on screen cannot run anything.
        self.pending.lock().unwrap().clear();
        let _ = self.send(&json!({ "type": "abort" }));
        if let Some(turn) = turn {
            crate::agent_events::emit_aborted(&turn.request_id);
        }
    }

    /// Interrupts the turn with a new instruction.
    pub fn steer(&self, text: &str) -> Result<(), String> {
        if self.turn.lock().unwrap().is_none() {
            return Err("the assistant is not working on anything".to_string());
        }
        self.send(&json!({ "type": "steer", "text": text }))
    }

    /// Ends the turn in flight, and says why.
    fn stop_turn(&self, request_id: &str, why: &str) {
        if !self.owns(request_id) {
            return;
        }
        self.abort();
        crate::agent_events::emit_error(request_id, why);
    }

    /// Counts an operation against the turn, and says whether the turn has had its share.
    fn count_call(&self, request_id: &str) -> bool {
        let mut turn = self.turn.lock().unwrap();
        match turn.as_mut() {
            Some(turn) if turn.request_id == request_id => {
                turn.calls += 1;
                turn.calls <= MAX_TOOL_CALLS
            }
            // A call from a turn that is over is not this turn's business.
            _ => true,
        }
    }

    fn end_turn(&self, request_id: &str) {
        let ours = matches!(&*self.turn.lock().unwrap(), Some(turn) if turn.request_id == request_id);
        if ours {
            *self.turn.lock().unwrap() = None;
        }
        self.set_status(|status| status.busy = false);
    }

    /// Stops the sidecar's process where it stands.
    fn stop_process(&self) {
        if let Some(inner) = self.inner.lock().unwrap().as_mut() {
            let _ = inner.child.kill();
        }
    }

    pub fn shutdown(&self) {
        self.set_status(|status| status.state = "stopped".to_string());
        let Some(mut inner) = self.inner.lock().unwrap().take() else { return };
        let _ = inner.send(&json!({ "type": "reset" }));
        // The process is waited for off the thread that asked, which may be the one
        // drawing the window.
        std::thread::spawn(move || {
            for _ in 0..20 {
                match inner.child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                    Err(_) => break,
                }
            }
            let _ = inner.child.kill();
        });
    }

    /// Stops the assistant for the account that is leaving: the turn in flight, the
    /// sidecar that holds that account's conversation and key, and what is remembered
    /// about its project.
    pub fn sign_out(&self) {
        self.abort();
        self.shutdown();
        *self.project.lock().unwrap() = None;
        *self.session.lock().unwrap() = None;
        *self.disabled.lock().unwrap() = HashSet::new();
        crate::agent_events::emit_status(&self.status());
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

    /// Writes one line about an operation to the log, so that what the
    /// assistant did can be read afterwards.
    fn log(&self, entry: Value) {
        let dir = self.data_dir.join("agent");
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("log.jsonl")) else {
            return;
        };
        let mut entry = entry;
        if let Some(object) = entry.as_object_mut() {
            object.insert("time".to_string(), json!(now_iso()));
        }
        let _ = writeln!(file, "{entry}");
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
    pending: &Arc<Mutex<HashMap<String, Pending>>>,
) {
    let kind = msg.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
    match kind.as_str() {
        "delta" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if !agent.owns(&request_id) {
                return;
            }
            let text = msg.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
            crate::agent_events::emit_delta(&request_id, &text);
        }
        "tool_call" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            // A turn that was stopped is not run: its tools are not called, and nothing
            // it asked for reaches the pane.
            if !agent.owns(&request_id) {
                return;
            }
            let call_id = msg.get("callId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = msg.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let arguments = msg.get("arguments").cloned().unwrap_or(json!({}));
            let within_budget = agent.count_call(&request_id);
            let pending = pending.clone();
            let app_state = app_state.clone();
            let agent = agent.clone();
            crate::agent_events::emit_tool(&request_id, &call_id, &name, "running");
            tauri::async_runtime::spawn(async move {
                let reply = if within_budget {
                    // A tool that dies takes its task with it, and the sidecar would wait
                    // for an answer that never came. This way it is answered with a failure.
                    let work = {
                        let (agent, app_state, request_id) = (agent.clone(), app_state.clone(), request_id.clone());
                        let (name, arguments, pending) = (name.clone(), arguments.clone(), pending.clone());
                        tauri::async_runtime::spawn(async move {
                            run_tool(&agent, &app_state, &request_id, &name, &arguments, &pending).await
                        })
                    };
                    match work.await {
                        Ok(reply) => reply,
                        Err(_) => ToolReply::failed("that operation failed unexpectedly, so it was stopped"),
                    }
                } else {
                    ToolReply::failed(format!(
                        "this turn has already taken {MAX_TOOL_CALLS} operations; stop and tell the user what you found"
                    ))
                };
                if !agent.owns(&request_id) {
                    // The turn was stopped while the tool ran, and the sidecar already knows.
                    return;
                }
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
                if !within_budget {
                    agent.stop_turn(&request_id, &format!(
                        "The assistant made {MAX_TOOL_CALLS} operations in one turn and was stopped."
                    ));
                }
            });
        }
        "done" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if !agent.owns(&request_id) {
                return;
            }
            agent.end_turn(&request_id);
            crate::agent_events::emit_done(&request_id);
        }
        "error" => {
            let request_id = msg.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let message = msg.get("message").and_then(|v| v.as_str()).unwrap_or("the assistant failed").to_string();
            let error_kind = msg.get("kind").and_then(|v| v.as_str()).unwrap_or("unknown").to_string();
            // An error that belongs to no turn is the sidecar failing at something else,
            // such as opening a conversation. It is still worth showing.
            if !request_id.is_empty() {
                if !agent.owns(&request_id) {
                    return;
                }
                agent.end_turn(&request_id);
            }
            crate::agent_events::emit_error_kind(&request_id, &message, &error_kind);
        }
        "session" => {
            let id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let messages: Vec<Value> = msg.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            // A conversation that was started, or opened, is the one in use.
            *agent.session.lock().unwrap() = (!id.is_empty()).then_some(id.clone());
            crate::agent_events::emit_session(&id, &messages);
        }
        // "ping", and anything else the sidecar may say that the pane does not need.
        _ => {}
    }
}

/// Runs a tool, when the user permits it.
async fn run_tool(
    agent: &Arc<AgentSidecar>,
    app_state: &Arc<AppState>,
    request_id: &str,
    name: &str,
    arguments: &Value,
    pending: &Arc<Mutex<HashMap<String, Pending>>>,
) -> ToolReply {
    let started = Instant::now();
    let Some(spec) = crate::agent_tools::find(name) else {
        return ToolReply::failed(format!("there is no tool called {name}"));
    };
    if agent.disabled().iter().any(|disabled| disabled == name) {
        return ToolReply::failed("that tool is turned off for this project");
    }
    // Nothing is asked of the user about something that cannot be done.
    if let Err(problem) = crate::agent_tools::check(app_state, name, arguments) {
        return ToolReply::failed(problem);
    }

    // A question is its own permission: it goes to the user and waits.
    if name == "ask_user" {
        let question = arguments.get("question").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let options: Vec<String> = arguments
            .get("options")
            .and_then(|v| v.as_array())
            .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let call_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(call_id.clone(), Pending { request_id: request_id.to_string(), tx });
        crate::agent_events::emit_question(&call_id, &question, &options);
        let answer = match tokio::time::timeout(ANSWER_TIMEOUT, rx).await {
            Ok(Ok(Reply::Answer(text))) if !text.trim().is_empty() => Some(text),
            _ => None,
        };
        pending.lock().unwrap().remove(&call_id);
        agent.log(json!({
            "tool": name,
            "question": question,
            "answered": answer.is_some(),
        }));
        return match answer {
            Some(text) => ToolReply::ok(format!("The user answered: {text}"), json!({ "answered": true })),
            None => ToolReply::failed("the user did not answer"),
        };
    }
    let permission = agent.permission();
    let mut decision = "not needed";
    if crate::agent_tools::needs_approval(spec, &permission) {
        let call_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(call_id.clone(), Pending { request_id: request_id.to_string(), tx });
        let preview = crate::agent_tools::preview(app_state, name, arguments);
        crate::agent_events::emit_approval(&call_id, name, arguments, &preview);
        let approved = match tokio::time::timeout(ANSWER_TIMEOUT, rx).await {
            Ok(Ok(Reply::Decision(answer))) => {
                decision = if answer { "allowed" } else { "refused" };
                answer
            }
            Ok(Ok(Reply::Answer(_))) => {
                decision = "refused";
                false
            }
            // The turn was stopped, or the sidecar is gone: nobody answered, so nothing is done.
            Ok(Err(_)) => {
                decision = "no answer";
                false
            }
            Err(_) => {
                pending.lock().unwrap().remove(&call_id);
                agent.log(json!({ "tool": name, "arguments": arguments, "decision": "no answer", "ok": false }));
                return ToolReply::failed("no answer came, so nothing was changed");
            }
        };
        pending.lock().unwrap().remove(&call_id);
        if !approved {
            agent.log(json!({ "tool": name, "arguments": arguments, "decision": decision, "ok": false }));
            return ToolReply::failed("the user did not allow that, so it was not done");
        }
    }
    // The user may have stopped the turn while the card was on screen.
    if !agent.owns(request_id) {
        agent.log(json!({ "tool": name, "arguments": arguments, "decision": decision, "ok": false, "error": "the turn was stopped" }));
        return ToolReply::failed("the turn was stopped, so nothing was changed");
    }

    let reply = match crate::agent_tools::run(app_state, name, arguments).await {
        Ok((content, details)) => ToolReply::ok(content, details),
        Err(error) => ToolReply::failed(error),
    };
    agent.log(json!({
        "tool": name,
        "arguments": arguments,
        "decision": decision,
        "ok": reply.ok,
        "error": reply.error,
        "ms": started.elapsed().as_millis() as u64,
    }));
    reply
}

impl ToolReply {
    fn ok(content: String, details: Value) -> Self {
        Self { ok: true, content, error: None, details }
    }

    fn failed(error: impl Into<String>) -> Self {
        Self { ok: false, content: String::new(), error: Some(error.into()), details: Value::Null }
    }
}

/// Where the API keys live in the operating system's keychain.
const KEYCHAIN_SERVICE: &str = "analyzer";

/// The keychain entry for a provider's key, kept apart for each account.
pub fn key_entry(account: Option<&str>, provider: &str) -> String {
    match account {
        Some(account) if !account.is_empty() => format!("{account}:{provider}"),
        _ => provider.to_string(),
    }
}

/// Stores an API key in the operating system's keychain.
pub fn set_key(entry: &str, key: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, entry)
        .and_then(|entry| entry.set_password(key))
        .map_err(|e| e.to_string())
}

/// Whether there is a key under this entry.
pub fn has_key(entry: &str) -> bool {
    get_key(entry).is_some()
}

/// Reads the API key under this entry, if there is one.
pub fn get_key(entry: &str) -> Option<String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, entry).ok().and_then(|entry| entry.get_password().ok())
}

/// Forgets the API key under this entry.
pub fn delete_key(entry: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, entry)
        .and_then(|entry| entry.delete_credential())
        .map_err(|e| e.to_string())
}

/// The file the sidecar runs. It ships with the app and is built from `agent/`.
pub fn script_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ANALYZER_AGENT_SCRIPT") {
        return Some(PathBuf::from(path));
    }
    let exe = std::env::current_exe().ok()?;
    let bundled = crate::sidecar::resources_dir().map(|dir| dir.join("agent").join("dist").join("agent.js"));
    bundled.filter(|path| path.is_file()).or_else(|| {
        exe.ancestors()
            .skip(1)
            .take(8)
            .map(|dir| dir.join("agent").join("dist").join("agent.js"))
            .find(|path| path.is_file())
    })
}

/// The node the sidecar runs on.
pub fn node_path() -> String {
    if let Ok(node) = std::env::var("ANALYZER_NODE") {
        return node;
    }
    // The one that ships inside the app: an app opened from Finder does not see the shells'
    // PATH, and so not a Node that was installed with a version manager.
    if let Some(node) = crate::sidecar::resources_dir().map(|dir| dir.join("node")).filter(|path| path.is_file()) {
        return node.to_string_lossy().into_owned();
    }
    "node".to_string()
}

/// Whether an id is one the sidecar would accept, and so could only name a file in the
/// folder it was given.
fn is_session_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A folder name for a project path: readable, and different for every path.
pub fn project_key(path: &str) -> String {
    // FNV-1a, so that two paths that differ only in punctuation stay apart.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in path.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let name: String = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("project")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .take(40)
        .collect();
    format!("{name}-{:016x}", hash)
}

/// The text of a stored message, without the state of the app that went with it.
fn message_text(content: &Value) -> String {
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    match text.find("\n\n<notebook_context>") {
        Some(at) => text[..at].to_string(),
        None => text,
    }
}

/// The first part of a line, on a character boundary.
fn shorten(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let cut: String = text.chars().take(limit).collect();
    format!("{cut}…")
}

/// The time now, as a date and time in UTC.
fn now_iso() -> String {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_secs()).unwrap_or(0);
    format_utc(seconds)
}

/// Seconds since 1970 as a date and time in UTC.
fn format_utc(seconds: u64) -> String {
    let (days, rest) = (seconds / 86_400, seconds % 86_400);
    // Days since 1970 to a calendar date.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year_of_era + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3600, (rest % 3600) / 60, rest % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::OnceLock;

    use crate::engine::Engine;
    use crate::session::Workspace;
    use crate::sidecar::PythonInfo;

    /// An assistant with a project open, and a folder of its own to keep things in.
    fn sidecar() -> (Arc<AgentSidecar>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("analyzer-agent-test-{}", uuid::Uuid::new_v4()));
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let state = Arc::new(AppState {
            engine: Arc::new(Engine::new().unwrap()),
            ws: Mutex::new(Workspace::default()),
            sidecar: OnceLock::new(),
            agent: OnceLock::new(),
            run_seq: AtomicU64::new(0),
            run_done: Arc::new(tokio::sync::Notify::new()),
            python: Mutex::new(PythonInfo::default()),
            notify: Box::new(|_| {}),
            data_addr: String::new(),
            setting_up: AtomicBool::new(false),
        });
        crate::commands::open_project(&state, &project).unwrap();
        (AgentSidecar::new(state, dir), project)
    }

    #[test]
    fn a_tool_turned_off_stays_off_when_the_project_is_opened_again() {
        let (agent, _) = sidecar();
        agent.use_project().unwrap();
        agent.set_policy(AgentPolicy { disabled: vec!["write_file".to_string()] }).unwrap();

        // The project is opened again, as it is when the app starts.
        *agent.project.lock().unwrap() = None;
        agent.use_project().unwrap();
        assert_eq!(agent.policy().disabled, vec!["write_file".to_string()]);
        assert_eq!(agent.disabled(), vec!["write_file".to_string()]);
    }

    #[test]
    fn a_tool_that_is_not_a_tool_cannot_be_turned_off() {
        let (agent, _) = sidecar();
        agent.use_project().unwrap();
        agent.set_policy(AgentPolicy { disabled: vec!["rm_rf".to_string(), "write_file".to_string()] }).unwrap();
        assert_eq!(agent.policy().disabled, vec!["write_file".to_string()]);
    }

    #[test]
    fn forgetting_another_conversation_leaves_the_one_in_use() {
        let (agent, project) = sidecar();
        agent.use_project().unwrap();
        let dir = agent.project_dir(&project.to_string_lossy());
        std::fs::create_dir_all(&dir).unwrap();
        for (id, text) in [("old", "the old one"), ("current", "the current one")] {
            let header = json!({ "type": "session", "version": 3, "id": id, "timestamp": "2026-12-26T00:00:00Z", "cwd": "/x" });
            let message = json!({
                "type": "message", "id": "e1", "parentId": null, "timestamp": "2026-12-26T00:00:00Z",
                "message": { "role": "user", "content": text, "timestamp": 0 }
            });
            std::fs::write(dir.join(format!("{id}.jsonl")), format!("{header}\n{message}\n")).unwrap();
        }
        assert_eq!(agent.sessions().len(), 2);

        *agent.session.lock().unwrap() = Some("current".to_string());
        agent.delete_session("old").unwrap();
        assert_eq!(agent.session.lock().unwrap().as_deref(), Some("current"));
        let left = agent.sessions();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].title, "the current one");
    }

    #[test]
    fn nothing_but_a_conversation_can_be_forgotten() {
        let (agent, project) = sidecar();
        agent.use_project().unwrap();
        std::fs::create_dir_all(agent.project_dir(&project.to_string_lossy())).unwrap();
        // The log the assistant keeps beside the projects' folders.
        let log = project.parent().unwrap().join("agent").join("log.jsonl");
        std::fs::write(&log, "{}").unwrap();

        for id in ["../log", "..", "/etc/hosts", "log", ""] {
            assert!(agent.delete_session(id).is_err(), "{id} was accepted");
        }
        assert!(log.exists(), "the log is still there");
    }

    #[test]
    fn a_turn_that_is_stopped_leaves_nothing_waiting_for_the_user() {
        let (agent, _) = sidecar();
        *agent.turn.lock().unwrap() = Some(Turn { request_id: "r1".to_string(), calls: 0 });
        let (tx, mut rx) = oneshot::channel();
        agent.pending.lock().unwrap().insert("k1".to_string(), Pending { request_id: "r1".to_string(), tx });

        agent.abort();

        assert!(agent.turn.lock().unwrap().is_none(), "the turn is over");
        assert!(agent.pending.lock().unwrap().is_empty(), "nothing is waiting");
        assert!(!agent.status().busy);
        assert!(rx.try_recv().is_err(), "what was waiting was answered with nothing");
        // The card may still be on screen; clicking it does nothing.
        assert!(tauri::async_runtime::block_on(agent.approve("k1", true)).is_err());
        // And the next message is not refused as a second one.
        let error = agent.prompt("r2", "again", "").unwrap_err();
        assert!(!error.contains("still working"), "{error}");
    }

    #[test]
    fn a_second_message_is_refused_while_a_turn_is_in_flight() {
        let (agent, _) = sidecar();
        *agent.turn.lock().unwrap() = Some(Turn { request_id: "r1".to_string(), calls: 0 });
        let error = agent.prompt("r2", "again", "").unwrap_err();
        assert!(error.contains("still working"), "{error}");
        assert!(agent.owns("r1"), "the turn in flight is left alone");
        assert!(!agent.owns("r2"));
    }

    #[test]
    fn starting_another_conversation_stops_the_turn_in_flight() {
        let (agent, _) = sidecar();
        *agent.turn.lock().unwrap() = Some(Turn { request_id: "r1".to_string(), calls: 0 });
        agent.new_session().unwrap();
        assert!(agent.turn.lock().unwrap().is_none());
        assert!(!agent.owns("r1"), "what that turn says from now on is not heard");
    }

    #[test]
    fn signing_out_leaves_nothing_of_the_account_behind() {
        let (agent, _) = sidecar();
        agent.use_project().unwrap();
        *agent.session.lock().unwrap() = Some("s1".to_string());
        *agent.disabled.lock().unwrap() = ["write_file".to_string()].into_iter().collect();

        agent.sign_out();

        assert!(agent.project.lock().unwrap().is_none());
        assert!(agent.current_session().is_none());
        assert!(agent.disabled().is_empty());
        assert_eq!(agent.status().state, "stopped");
    }

    #[test]
    fn only_the_ids_the_sidecar_would_accept_are_conversations() {
        assert!(is_session_id("8f3c1a2b-0d4e-4f6a-9c1d-2e3f4a5b6c7d"));
        for id in ["", "..", "../log", "a/b", "a.jsonl", "a b"] {
            assert!(!is_session_id(id), "{id} was accepted");
        }
    }

    #[test]
    fn a_project_key_is_readable_and_differs_for_every_path() {
        let key = project_key("/Users/me/Desktop/sales analysis");
        assert!(key.starts_with("sales-analysis-"), "{key}");
        assert_ne!(key, project_key("/Users/me/Desktop/sales-analysis"));
        assert_eq!(key, project_key("/Users/me/Desktop/sales analysis"));
    }

    #[test]
    fn a_stored_message_does_not_carry_the_state_of_the_app() {
        let content = json!("What is in the table?\n\n<notebook_context>\nNotebook: demo\n</notebook_context>");
        assert_eq!(message_text(&content), "What is in the table?");
        let blocks = json!([{ "type": "text", "text": "Hello" }, { "type": "toolCall", "name": "query" }]);
        assert_eq!(message_text(&blocks), "Hello");
    }

    #[test]
    fn a_long_title_is_cut_on_a_character() {
        assert_eq!(shorten("short", 10), "short");
        assert_eq!(shorten("abcdefghij", 5), "abcde…");
    }

    #[test]
    fn the_date_is_written_in_utc() {
        // 2026-12-26T19:54:06Z
        assert_eq!(format_utc(1_798_314_846), "2026-12-26T19:54:06Z");
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
    }
}
