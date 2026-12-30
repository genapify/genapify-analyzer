//! What happens when the assistant goes wrong: the notebook has to keep working.
//!
//! Skipped when the assistant's program has not been built, or Node is not there.

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use analyzer_lib::agent::{self, AgentSettings, AgentSidecar};
use analyzer_lib::commands;
use analyzer_lib::engine::Engine;
use analyzer_lib::notebook::CellKind;
use analyzer_lib::session::{AppState, Workspace};
use analyzer_lib::sidecar::PythonInfo;

fn state() -> Arc<AppState> {
    Arc::new(AppState {
        engine: Arc::new(Engine::new().unwrap()),
        ws: Mutex::new(Workspace::default()),
        sidecar: OnceLock::new(),
        agent: OnceLock::new(),
        run_seq: std::sync::atomic::AtomicU64::new(0),
        run_done: Arc::new(tokio::sync::Notify::new()),
        python: Mutex::new(PythonInfo::default()),
        notify: Box::new(|_| {}),
        data_addr: String::new(),
        setting_up: AtomicBool::new(false),
    })
}

/// A folder of the app's own, for one test.
fn data_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("analyzer-agent-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn settings(permission: &str) -> AgentSettings {
    AgentSettings { permission: permission.to_string(), ..Default::default() }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The assistant's sidecar, on a scripted provider so that it never reaches a model.
fn assistant(state: &Arc<AppState>, dir: &std::path::Path, script: &str) -> Option<Arc<AgentSidecar>> {
    let program = agent::script_path()?;
    let node = agent::node_path();
    if std::process::Command::new(&node).arg("--version").output().is_err() {
        eprintln!("skipped: {node} is not there");
        return None;
    }
    let assistant = AgentSidecar::new(state.clone(), dir.to_path_buf());
    assistant.start_with(&program, &node, Some(script)).unwrap();
    Some(assistant)
}

#[test]
fn the_assistant_is_started_with_nothing_it_did_not_need() {
    let dir = data_dir();
    // A secret in the app's own environment, of the kind the sidecar must not inherit.
    std::env::set_var("ANTHROPIC_API_KEY", "sk-ant-not-for-the-sidecar");
    let state = state();
    let Some(assistant) = assistant(&state, &dir, r#"[{"text":"hello"}]"#) else { return };

    let status = assistant.status();
    assert_eq!(status.state, "online");
    assert!(status.env.contains(&"PATH".to_string()), "{:?}", status.env);
    assert!(!status.env.contains(&"ANTHROPIC_API_KEY".to_string()), "the key must not be inherited: {:?}", status.env);
    assert!(!status.env.contains(&"ANALYZER_DATA_ADDR".to_string()), "the engine's address must not be inherited: {:?}", status.env);
    assistant.shutdown();
    std::env::remove_var("ANTHROPIC_API_KEY");
}

#[test]
fn killing_the_assistant_leaves_the_notebook_working() {
    let dir = data_dir();
    let state = state();
    let Some(assistant) = assistant(&state, &dir, r#"[{"text":"hello"}]"#) else { return };

    let pid = assistant.pid().expect("the sidecar is running");
    std::process::Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap();
    wait_for("the sidecar to be missed", || assistant.status().state == "error");
    assert_eq!(assistant.status().error.as_deref(), Some("the assistant stopped"));

    // The notebook carries on as if nothing had happened.
    let view = commands::add_cell(&state, CellKind::Sql, None, None);
    let id = view.cells[0].cell.id.clone();
    tauri::async_runtime::block_on(commands::set_source(&state, &id, "SELECT 1 AS one")).unwrap();
    commands::start_run(&state, vec![id.clone()]).unwrap();
    wait_for("the cell to run", || {
        let mut ws = state.ws.lock().unwrap();
        let state = ws.notebook().cell(&id).map(|cell| cell.state);
        drop(ws);
        state == Some(analyzer_lib::notebook::CellState::Ok)
    });
}

#[test]
fn a_turn_is_stopped_when_it_takes_too_many_operations() {
    let dir = data_dir();
    // Forty-one reads in a row, then a sentence. The turn must not get through them all.
    let mut steps: Vec<String> = (0..41).map(|_| r#"{"tool":{"name":"list_context","arguments":{}}}"#.to_string()).collect();
    steps.push(r#"{"text":"done"}"#.to_string());
    let state = state();
    let Some(assistant) = assistant(&state, &dir, &format!("[{}]", steps.join(","))) else { return };
    assistant.set_permission("allow");
    assistant.configure(&settings("allow"), None).unwrap();
    assistant.send_catalogue().unwrap();
    assistant.prompt("r1", "count everything", "").unwrap();
    wait_for("the turn to be stopped", || !assistant.status().busy);

    let log = std::fs::read_to_string(dir.join("agent").join("log.jsonl")).unwrap_or_default();
    let taken = log.lines().filter(|line| line.contains("\"tool\":\"list_context\"")).count();
    assert_eq!(taken, 40, "the turn was stopped at its limit:\n{log}");
    assistant.shutdown();
}

/// What the assistant asked, and the conversations it reported, without a window.
#[test]
fn a_question_is_asked_and_answered_and_a_conversation_is_kept() {
    use std::sync::mpsc;

    let dir = data_dir();
    let (heard_tx, heard_rx) = mpsc::channel::<(String, serde_json::Value)>();
    analyzer_lib::agent_events::listen(move |name, payload| {
        let _ = heard_tx.send((name.to_string(), payload.clone()));
    });
    let state = state();
    // A project, so that the assistant has somewhere to keep its conversations.
    let project = dir.join("project");
    std::fs::create_dir_all(&project).unwrap();
    commands::open_project(&state, &project).unwrap();

    let Some(assistant) = assistant(
        &state,
        &dir,
        r#"[{"tool":{"name":"ask_user","arguments":{"question":"Which region?","options":["North","West"]}}},{"text":"North it is."}]"#,
    ) else {
        return;
    };
    assistant.set_permission("allow");
    assistant.use_project().unwrap();
    assistant.configure(&settings("allow"), None).unwrap();
    assistant.send_catalogue().unwrap();
    assistant.prompt("r1", "chart one region", "").unwrap();

    // The question reaches the pane, and nothing is answered until the user answers.
    let asked = wait_for_event(&heard_rx, "agent://question");
    assert_eq!(asked["question"], "Which region?");
    assert_eq!(asked["options"], serde_json::json!(["North", "West"]));
    let call_id = asked["callId"].as_str().unwrap().to_string();
    tauri::async_runtime::block_on(assistant.answer(&call_id, "North")).unwrap();
    wait_for("the turn to end", || !assistant.status().busy);

    // What was said was kept with the project.
    let sessions = assistant.sessions();
    assert_eq!(sessions.len(), 1, "{sessions:?}");
    assert_eq!(sessions[0].title, "chart one region");
    assistant.shutdown();
}

/// The next event of a kind, as the pane would have heard it. Other assistants
/// in other tests are saying things too, so whatever else arrives is passed over.
fn wait_for_event(rx: &std::sync::mpsc::Receiver<(String, serde_json::Value)>, name: &str) -> serde_json::Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Ok((heard, payload)) = rx.recv_timeout(Duration::from_millis(200)) {
            if heard == name {
                return payload;
            }
        }
    }
    panic!("timed out waiting for {name}");
}

/// Stop takes the cards away, and leaves the assistant ready for the next message.
#[test]
fn stopping_a_turn_drops_what_it_was_waiting_for() {
    use std::sync::mpsc;

    let dir = data_dir();
    let (heard_tx, heard_rx) = mpsc::channel::<(String, serde_json::Value)>();
    analyzer_lib::agent_events::listen(move |name, payload| {
        let _ = heard_tx.send((name.to_string(), payload.clone()));
    });
    let state = state();
    let Some(assistant) = assistant(
        &state,
        &dir,
        r#"[{"tool":{"name":"add_cell","arguments":{"kind":"sql","source":"SELECT 1"}}},{"text":"first"},{"text":"second"}]"#,
    ) else {
        return;
    };
    assistant.configure(&settings("ask-all"), None).unwrap();
    assistant.send_catalogue().unwrap();
    assistant.prompt("r1", "add a cell", "").unwrap();

    // The card is on screen, and nothing happens until the user answers.
    let asked = wait_for_event(&heard_rx, "agent://approval");
    let call_id = asked["callId"].as_str().unwrap().to_string();
    assert_eq!(state.view().cells.len(), 0, "the cell was not added without permission");

    // The user presses Stop.
    assistant.abort();
    let stopped = wait_for_event(&heard_rx, "agent://aborted");
    assert_eq!(stopped["requestId"], "r1");
    assert!(!assistant.status().busy);

    // The card is still on screen, and clicking it does nothing.
    assert!(tauri::async_runtime::block_on(assistant.approve(&call_id, true)).is_err());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(state.view().cells.len(), 0, "the cell was not added after the turn was stopped");

    // And the assistant is ready for the next message.
    assistant.prompt("r2", "again", "").unwrap();
    wait_for("the next turn to end", || !assistant.status().busy);
    assert_eq!(state.view().cells.len(), 0);
    assistant.shutdown();
}

#[test]
fn a_turn_that_never_ends_is_stopped() {
    let dir = data_dir();
    // A tool call that the user never answers leaves the turn waiting.
    let state = state();
    let Some(assistant) = assistant(&state, &dir, r#"[{"tool":{"name":"add_cell","arguments":{"kind":"sql","source":"SELECT 1"}}}]"#) else { return };
    assistant.configure(&settings("ask-all"), None).unwrap();
    assistant.send_catalogue().unwrap();
    assistant.prompt("r1", "add a cell", "").unwrap();
    wait_for("the turn to start", || assistant.status().busy);
    std::thread::sleep(Duration::from_millis(500));

    // Nothing changed while the assistant waited.
    assert_eq!(state.view().cells.len(), 0, "the cell was not added without permission");
    assert!(assistant.status().busy, "it is still waiting for the user");
    assistant.shutdown();
}
