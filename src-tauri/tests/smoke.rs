//! End-to-end check of the backend: engine, kernel, data channel and scheduler.
//! Skipped when the sidecar virtualenv has not been created.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use analyzer_lib::commands;
use analyzer_lib::data;
use analyzer_lib::engine::Engine;
use analyzer_lib::notebook::{CellKind, CellState};
use analyzer_lib::project;
use analyzer_lib::session::{AppState, Workspace};
use analyzer_lib::sidecar::{self, PythonInfo, Sidecar};

#[test]
fn runs_the_sample_notebook() {
    let Some((python, module_dir)) = sidecar::resolve_python() else {
        eprintln!("skipped: sidecar/.venv does not exist");
        return;
    };

    let engine = Arc::new(Engine::new().unwrap());
    let data_addr = tauri::async_runtime::block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        tauri::async_runtime::spawn(data::serve(engine.clone(), listener));
        addr
    });
    let state = Arc::new(AppState {
        engine: engine.clone(),
        ws: Mutex::new(Workspace::default()),
        sidecar: OnceLock::new(),
        agent: OnceLock::new(),
        run_seq: std::sync::atomic::AtomicU64::new(0),
        run_done: std::sync::Arc::new(tokio::sync::Notify::new()),
        python: Mutex::new(PythonInfo::default()),
        notify: Box::new(|_| {}),
        data_addr: data_addr.clone(),
        setting_up: std::sync::atomic::AtomicBool::new(false),
    });
    let sidecar = Sidecar::new({
        let state = state.clone();
        move || state.emit()
    });
    state.sidecar.set(sidecar.clone()).ok().unwrap();
    sidecar.start(&python, &module_dir, &data_addr).unwrap();

    let dir = std::env::temp_dir().join(format!("analyzer-smoke-{}", uuid::Uuid::new_v4()));
    project::create_sample(&dir, &engine).unwrap();
    commands::open_project(&state, &dir).unwrap();
    tauri::async_runtime::block_on(commands::analyze_python(state.clone()));

    // The Python cell defines `top`, which the outline should now show.
    let names: Vec<String> = state.ws.lock().unwrap().notebook().nb.cells.iter().map(|c| c.name.clone()).collect();
    assert_eq!(names, ["sales_2026", "top_regions", "monthly", "top", "", ""]);

    commands::start_run(&state, vec!["c1".to_string()]).unwrap();
    let deadline = Instant::now() + Duration::from_secs(90);
    // The runner starts on the async runtime: wait for it to pick the run up, then to finish.
    loop {
        let ws = state.ws.lock().unwrap();
        let moved = ws.notebooks[ws.active].nb.cells.iter().any(|c| c.state != CellState::Never);
        if ws.running || moved {
            break;
        }
        assert!(Instant::now() < deadline, "the run did not start");
        drop(ws);
        std::thread::sleep(Duration::from_millis(20));
    }
    while state.ws.lock().unwrap().running {
        assert!(Instant::now() < deadline, "the run did not finish in time");
        std::thread::sleep(Duration::from_millis(100));
    }

    let ws = state.ws.lock().unwrap();
    let nb = &ws.notebooks[ws.active];
    // Markdown cells are prose and never run.
    let cells: Vec<(String, String, Option<String>)> = nb
        .nb
        .cells
        .iter()
        .filter(|c| c.kind != CellKind::Markdown)
        .map(|c| (c.id.clone(), format!("{:?}", c.state), c.error.clone()))
        .collect();
    assert!(cells.iter().all(|(_, state, _)| state == "Ok"), "{cells:?}");
    assert_eq!(nb.nb.cells[1].outputs.len(), 1, "the second cell should have a table output");
    drop(ws);

    // Every result is in the one catalog, including the frame from Python.
    let catalog: Vec<String> = engine.catalog().unwrap().into_iter().map(|i| i.name).collect();
    for name in ["sales_2026", "top_regions", "monthly", "top"] {
        assert!(catalog.iter().any(|c| c == name), "{name} missing from {catalog:?}");
    }
    assert_eq!(engine.table_info("top_regions").unwrap().rows, 6);
    assert_eq!(engine.table_info("top").unwrap().rows, 6);

    // Stopping: a long query and a long loop are interrupted, and their cells end up stale.
    for (kind, source) in [
        (CellKind::Sql, "SELECT count(*) FROM range(2000000000) t1(i), range(1000) t2(j)"),
        (CellKind::Python, "import time\nfor _ in range(600):\n    time.sleep(0.1)\n"),
    ] {
        let view = commands::add_cell(&state, kind, None, None);
        let id = view.cells.last().unwrap().cell.id.clone();
        tauri::async_runtime::block_on(commands::set_source(&state, &id, source)).unwrap();
        commands::start_run(&state, vec![id.clone()]).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let state_now = state.ws.lock().unwrap().notebook().cell(&id).map(|c| c.state);
            if state_now == Some(CellState::Running) {
                break;
            }
            assert!(Instant::now() < deadline, "the {kind:?} cell did not start");
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(300));
        commands::stop_run(&state);
        let deadline = Instant::now() + Duration::from_secs(30);
        while state.ws.lock().unwrap().running {
            assert!(Instant::now() < deadline, "the {kind:?} run did not stop");
            std::thread::sleep(Duration::from_millis(50));
        }
        let mut ws = state.ws.lock().unwrap();
        let cell = ws.notebook().cell(&id).unwrap();
        assert_eq!(cell.state, CellState::Stale, "{kind:?} cell after stop");
        assert_eq!(cell.reason.as_deref(), Some("stopped"));
    }
    // The kernel survived the interrupt.
    assert!(tauri::async_runtime::block_on(sidecar.analyze("x = 1")).is_ok());

    // Editing the notebook: a duplicate, then undo and redo of a delete.
    let view = commands::add_cell(&state, CellKind::Sql, Some("c2"), None);
    let id = view.cells[2].cell.id.clone();
    let view = commands::duplicate_cells(&state, &[id.clone()]).unwrap();
    let copy = view.cells[3].cell.id.clone();
    assert_eq!(view.cells[3].cell.name, "q21", "a copy of a SQL cell gets a name of its own");
    commands::delete_cells(&state, &[copy.clone()]).unwrap();
    assert_eq!(state.ws.lock().unwrap().notebook().index_of(&copy), None);

    let view = tauri::async_runtime::block_on(commands::step_history(&state, false)).unwrap();
    assert_eq!(view.cells[3].cell.id, copy, "undo puts the deleted cell back where it was");
    assert_eq!(view.cells[3].state, CellState::Never);
    assert_eq!(view.undo.as_ref().map(|u| u.label.as_str()), Some("duplicate cell"));
    assert_eq!(view.redo.as_ref().map(|r| r.label.as_str()), Some("delete cell"));

    let view = tauri::async_runtime::block_on(commands::step_history(&state, true)).unwrap();
    assert_eq!(view.cells.len(), 9, "redo deletes it again");
    assert!(view.redo.is_none());

    // Several cells move as one block, and come back in one step.
    let ids = vec!["c5".to_string(), "c6".to_string()];
    let view = commands::move_cells(&state, &ids, false).unwrap();
    let order: Vec<&str> = view.cells.iter().map(|c| c.cell.id.as_str()).collect();
    assert_eq!(order[3..7], ["c3", "c5", "c6", "c4"], "the two cells moved above the one that was before them");
    assert_eq!(view.undo.as_ref().map(|u| u.label.as_str()), Some("move 2 cells"));
    let view = tauri::async_runtime::block_on(commands::step_history(&state, false)).unwrap();
    let order: Vec<&str> = view.cells.iter().map(|c| c.cell.id.as_str()).collect();
    assert_eq!(order[3..6], ["c3", "c4", "c5"], "one undo puts both back");

    // A move that cannot happen changes nothing, and is not a step in the history.
    let label = view.undo.as_ref().map(|u| u.label.clone());
    let blocked = commands::move_cells(&state, &["c1".to_string()], false).unwrap();
    assert_eq!(blocked.cells[0].cell.id, "c1");
    assert_eq!(blocked.undo.as_ref().map(|u| u.label.clone()), label);

    // A notebook with no file is saved by giving it a name.
    commands::close_notebook(&state, 0).unwrap();
    assert!(state.ws.lock().unwrap().notebook().path.is_none());
    let view = commands::save_as(&state, "fresh").unwrap();
    assert_eq!(view.name, "fresh");
    assert!(!view.dirty);
    assert!(dir.join("fresh.analyzer").is_file());
    assert!(commands::save_as(&state, "fresh").is_err(), "an existing file is not overwritten");

    // A file database is attached under its name, remembered with the project, and let go again.
    let file = dir.join("extra.duckdb");
    let project = commands::add_connection(&state, "duckdb", "extra", Some(&file.to_string_lossy()), None).unwrap();
    assert_eq!(project.connections.len(), 1);
    assert!(state.engine.attached().unwrap().contains(&"extra".to_string()));
    assert!(commands::add_connection(&state, "duckdb", "extra", Some(&file.to_string_lossy()), None).is_err(), "a name is connected once");
    assert!(dir.join("connections.json").is_file());
    let project = commands::remove_connection(&state, "extra").unwrap();
    assert!(project.connections.is_empty());
    assert!(state.engine.attached().unwrap().is_empty());
    assert!(!dir.join("connections.json").exists(), "a project without connections has no file");

    // Opening another folder starts from an empty catalog.
    let other = std::env::temp_dir().join(format!("analyzer-smoke-{}-other", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&other).unwrap();
    commands::open_project(&state, &other).unwrap();
    assert!(engine.catalog().unwrap().is_empty(), "the previous folder's tables are gone");
    let _ = std::fs::remove_dir_all(&other);

    sidecar.shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}
