//! Analyzer: a notebook app for data analysis.

pub mod accounts;
pub mod agent;
pub mod agent_events;
pub mod agent_tools;
pub mod commands;
pub mod data;
pub mod engine;
pub mod history;
pub mod notebook;
pub mod project;
pub mod runner;
pub mod session;
pub mod sidecar;
pub mod sql;

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::{Emitter, Manager};

use crate::session::{AppState, Workspace};
use crate::sidecar::PythonInfo;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let engine = Arc::new(engine::Engine::new()?);

            // The kernel reaches the engine over a loopback socket that only this app knows.
            let listener = tauri::async_runtime::block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))?;
            let data_addr = listener.local_addr()?.to_string();
            tauri::async_runtime::spawn(data::serve(engine.clone(), listener));

            let handle = app.handle().clone();
            agent_events::set_handle(handle.clone());
            let state = Arc::new(AppState {
                engine: engine.clone(),
                ws: Mutex::new(Workspace::default()),
                sidecar: OnceLock::new(),
                agent: OnceLock::new(),
                run_seq: std::sync::atomic::AtomicU64::new(0),
                run_done: std::sync::Arc::new(tokio::sync::Notify::new()),
                python: Mutex::new(PythonInfo::default()),
                notify: Box::new(move |view| {
                    let _ = handle.emit("notebook://updated", view);
                }),
                data_addr: data_addr.clone(),
                setting_up: AtomicBool::new(false),
            });
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("analyzer"));
            let agent = agent::AgentSidecar::new(state.clone(), data_dir);
            let _ = state.agent.set(agent);
            let sidecar = sidecar::Sidecar::new({
                let state = state.clone();
                move || state.emit()
            });
            let _ = state.sidecar.set(sidecar.clone());

            let info = match sidecar::resolve_python() {
                Some((python, module_dir)) => match sidecar.start(&python, &module_dir, &data_addr) {
                    Ok(()) => PythonInfo {
                        available: true,
                        version: sidecar::python_version(&python),
                        path: Some(python.to_string_lossy().to_string()),
                        error: None,
                    },
                    Err(err) => PythonInfo { path: Some(python.to_string_lossy().to_string()), error: Some(err), ..Default::default() },
                },
                None => PythonInfo {
                    error: Some(if sidecar::resources_dir().is_some() {
                        "This copy of the app has no Python runtime. Install the app again.".to_string()
                    } else {
                        "Python runtime not found. Set ANALYZER_PYTHON, or create sidecar/.venv.".to_string()
                    }),
                    ..Default::default()
                },
            };
            *state.python.lock().unwrap() = info;

            let dir = initial_project(app, &engine);
            if let Err(err) = commands::open_project(&state, &dir) {
                eprintln!("could not open {}: {err}", dir.display());
            }

            app.manage(state.clone());
            tauri::async_runtime::spawn(commands::analyze_python(state));

            // Whoever was signed in when the app last closed is still signed in, if they asked to be.
            if let Ok(dir) = app.path().app_data_dir() {
                let settings = std::fs::read_to_string(dir.join("settings.json")).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
                if let Some(session) = settings.and_then(|settings| accounts::remembered(&settings, &dir)) {
                    accounts::restore(session);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::project_open,
            commands::notebook_open,
            commands::notebook_create,
            commands::notebook_save,
            commands::notebook_save_as,
            commands::notebook_save_all,
            commands::notebook_activate,
            commands::notebook_close,
            commands::cell_add,
            commands::cell_delete,
            commands::cells_delete,
            commands::cell_move,
            commands::cells_move,
            commands::cell_duplicate,
            commands::cells_duplicate,
            commands::cell_set_source,
            commands::cell_set_name,
            commands::cell_set_chart,
            commands::notebook_undo,
            commands::notebook_redo,
            commands::cell_run,
            commands::cells_run,
            commands::cell_outputs,
            commands::run_stale,
            commands::run_all,
            commands::run_stop,
            commands::kernel_restart,
            commands::python_setup,
            commands::table_fetch,
            commands::table_count,
            commands::chart_data,
            commands::table_info,
            commands::table_profile,
            commands::catalog,
            commands::table_columns,
            commands::connection_add,
            commands::connection_remove,
            commands::write_text_file,
            commands::dev_report,
            commands::recent_clear,
            commands::image_read,
            commands::auth_current,
            commands::auth_register,
            commands::auth_login,
            commands::auth_logout,
            commands::auth_account_reset,
            commands::auth_profile_update,
            commands::auth_password_change,
            commands::auth_account_delete,
            commands::agent_status,
            commands::agent_settings_get,
            commands::agent_settings_set,
            commands::agent_key_set,
            commands::agent_key_delete,
            commands::agent_key_has,
            commands::agent_prompt,
            commands::agent_approve,
            commands::agent_abort,
            commands::agent_steer,
            commands::agent_answer,
            commands::agent_tools,
            commands::agent_policy_get,
            commands::agent_policy_set,
            commands::agent_sessions,
            commands::agent_session_open,
            commands::agent_session_new,
            commands::agent_session_delete,
        ])
        .on_window_event(|window, event| {
            // Unsaved work stops the window from closing; the frontend asks what to do with it.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let Some(state) = window.try_state::<Arc<AppState>>() else { return };
                let dirty = state.ws.lock().unwrap().notebooks.iter().any(|n| n.dirty);
                if dirty {
                    api.prevent_close();
                    let _ = window.emit("app://quit-requested", ());
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// The last project that was opened, or a sample project on first launch.
fn initial_project(app: &tauri::App, engine: &engine::Engine) -> PathBuf {
    let data = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("analyzer"));
    let settings = data.join("settings.json");
    if let Ok(text) = std::fs::read_to_string(&settings) {
        if let Some(dir) = serde_json::from_str::<serde_json::Value>(&text).ok().and_then(|v| v["project"].as_str().map(PathBuf::from)) {
            if dir.is_dir() {
                return dir;
            }
        }
    }
    let sample = data.join("sample-project");
    if let Err(err) = project::create_sample(&sample, engine) {
        eprintln!("could not create the sample project: {err}");
    }
    sample
}
