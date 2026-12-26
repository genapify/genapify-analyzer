//! A long notebook with heavy outputs must not make every snapshot heavy.
//! Outputs are fetched per cell; the snapshot only says which ones are new.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use analyzer_lib::engine::Engine;
use analyzer_lib::notebook::{Cell, CellKind, CellState, Notebook, Output};
use analyzer_lib::session::{AppState, OpenNotebook, Workspace};
use analyzer_lib::sidecar::PythonInfo;

#[test]
fn a_large_notebook_has_a_small_snapshot() {
    let engine = Arc::new(Engine::new().unwrap());
    let mut cells = Vec::new();
    for i in 0..200 {
        let mut cell = Cell::new(format!("c{i}"), CellKind::Sql, format!("q{i}"), "SELECT 1".to_string());
        cell.state = CellState::Ok;
        cell.outputs = vec![Output::Text { text: "x".repeat(50_000) }];
        cell.outputs_rev = 1;
        cells.push(cell);
    }
    let mut ws = Workspace::default();
    // The workspace opens with a notebook of its own, so the big one takes its place.
    ws.notebooks = vec![OpenNotebook::new(None, "big".to_string(), Notebook { version: 1, cells })];
    let state = AppState {
        engine,
        ws: Mutex::new(ws),
        sidecar: OnceLock::new(),
        agent: OnceLock::new(),
        run_seq: std::sync::atomic::AtomicU64::new(0),
        run_done: std::sync::Arc::new(tokio::sync::Notify::new()),
        python: Mutex::new(PythonInfo::default()),
        notify: Box::new(|_| {}),
        data_addr: String::new(),
        setting_up: std::sync::atomic::AtomicBool::new(false),
    };

    let started = Instant::now();
    let view = state.view();
    let bytes = serde_json::to_vec(&view).unwrap();
    println!("snapshot of {} cells: {} bytes in {:?}", view.cells.len(), bytes.len(), started.elapsed());
    assert_eq!(view.cells.len(), 200);
    assert!(bytes.len() < 1_000_000, "the snapshot is {} bytes", bytes.len());
    assert_eq!(view.cells[7].outputs_rev, 1, "it says which outputs the cell has");
    // The outputs are still there, to be fetched one cell at a time.
    let nb = state.ws.lock().unwrap();
    assert_eq!(nb.notebooks[0].nb.cells[7].outputs.len(), 1);
}
