//! Runs cells in dependency order, across the engine and the kernel.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

use crate::engine::{is_identifier, quote_ident};
use crate::notebook::{cell_number, stale_defs, Cell, CellKind, CellState, Output};
use crate::session::AppState;

/// Queues a run of `targets` and everything that depends on them, and says whether
/// there was anything to run.
/// Says so when another run is in progress, rather than dropping the request.
pub fn start(state: Arc<AppState>, targets: Vec<String>) -> Result<bool, String> {
    let (order, edges) = {
        let ws = state.ws.lock().unwrap();
        if ws.running {
            return Err(crate::commands::BUSY.to_string());
        }
        let nb = &ws.notebooks[ws.active];
        let mut want: HashSet<String> = HashSet::new();
        for id in &targets {
            want.extend(nb.graph.downstream(id));
        }
        let order: Vec<String> = nb.graph.order.iter().filter(|c| want.contains(c.as_str())).cloned().collect();
        let edges = nb.graph.edges.clone();
        (order, edges)
    };
    if order.is_empty() {
        return Ok(false);
    }
    {
        let mut ws = state.ws.lock().unwrap();
        if ws.running {
            return Err(crate::commands::BUSY.to_string());
        }
        // The run is claimed now, so that a second request does not slip in before the
        // task below has started.
        ws.running = true;
        ws.cancel.store(false, Ordering::SeqCst);
    }
    tauri::async_runtime::spawn(async move {
        state.emit();

        // Cells downstream of a cell that failed, and the cell that failed.
        let mut blocker: HashMap<String, String> = HashMap::new();
        let mut stopped = false;

        for id in &order {
            let cell = {
                let mut ws = state.ws.lock().unwrap();
                if ws.is_cancelled() {
                    stopped = true;
                    break;
                }
                let nb = ws.notebook();
                let reason = blocker.get(id).map(|f| format!("blocked by cell {}", cell_number(&nb.nb.cells, f)));
                let Some(c) = nb.cell(id) else { continue };
                if c.kind == CellKind::Markdown {
                    continue;
                }
                if let Some(reason) = reason {
                    c.state = CellState::Blocked;
                    c.reason = Some(reason);
                    continue;
                }
                c.state = CellState::Running;
                c.reason = None;
                c.error = None;
                c.clone()
            };
            state.emit();

            let started = Instant::now();
            let outcome = match cell.kind {
                CellKind::Sql => run_sql(&state, &cell).await,
                CellKind::Python => run_python(&state, &cell).await,
                _ => Ok(Vec::new()),
            };

            let mut failed = false;
            {
                let mut ws = state.ws.lock().unwrap();
                let cancelled = ws.is_cancelled();
                let nb = ws.notebook();
                let Some(c) = nb.cell(id) else { continue };
                // The cell was edited while it ran: `cell` is the copy that was run, and this is
                // the cell as it is now.
                let edited = c.source != cell.source || c.name != cell.name;
                c.duration_ms = Some(started.elapsed().as_millis() as u64);
                let error = match &outcome {
                    Ok(outputs) => outputs.iter().find_map(error_text),
                    Err(msg) => Some(msg.clone()),
                };
                match (outcome, error) {
                    (_, Some(_)) if cancelled => {
                        c.state = CellState::Stale;
                        c.reason = Some("stopped".to_string());
                        stopped = true;
                    }
                    (Ok(outputs), Some(msg)) => {
                        c.outputs = outputs;
                        c.outputs_rev += 1;
                        c.state = CellState::Error;
                        c.error = Some(msg);
                        failed = true;
                    }
                    (Ok(outputs), None) => {
                        c.outputs = outputs;
                        c.outputs_rev += 1;
                        if edited {
                            // The result is not the result of what is in the editor now, so the
                            // cell is stale rather than done.
                            c.state = CellState::Stale;
                            c.reason = Some("edited while running".to_string());
                        } else {
                            c.state = CellState::Ok;
                        }
                    }
                    (Err(msg), _) => {
                        c.state = CellState::Error;
                        c.error = Some(msg);
                        failed = true;
                    }
                }
            }
            if failed {
                let mut stack = vec![id.clone()];
                let mut seen = HashSet::new();
                while let Some(cur) = stack.pop() {
                    for (a, b) in &edges {
                        if a == &cur && seen.insert(b.clone()) {
                            blocker.insert(b.clone(), id.clone());
                            stack.push(b.clone());
                        }
                    }
                }
            }
            state.emit();
        }

        {
            let mut ws = state.ws.lock().unwrap();
            if stopped {
                let nb = ws.notebook();
                for id in &order {
                    if let Some(c) = nb.cell(id) {
                        if matches!(c.state, CellState::Ok | CellState::Running) {
                            c.state = CellState::Stale;
                            c.reason = Some("stopped".to_string());
                        }
                    }
                }
            }
            ws.running = false;
        }
        state.emit();
        // Tell anyone waiting for this run to finish.
        state.run_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        state.run_done.notify_waiters();
    });
    Ok(true)
}

/// Runs cells and waits for the run to finish.
pub async fn run_and_wait(state: Arc<AppState>, targets: Vec<String>) -> Result<(), String> {
    let before = state.run_seq.load(std::sync::atomic::Ordering::SeqCst);
    // Nothing to run is not a run. The sequence number only moves when cells have run,
    // so waiting for it after this would be waiting for ever.
    if !start(state.clone(), targets)? {
        return Ok(());
    }
    loop {
        // The waiter registers before it checks, so a run that finishes in
        // between is not missed.
        let notified = state.run_done.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if state.run_seq.load(std::sync::atomic::Ordering::SeqCst) != before {
            return Ok(());
        }
        notified.await;
    }
}

fn error_text(output: &Output) -> Option<String> {
    match output {
        Output::Error { ename, evalue, .. } => Some(format!("{ename}: {evalue}")),
        _ => None,
    }
}

/// The table a SQL cell's result is registered under.
fn result_name(cell: &Cell) -> String {
    if is_identifier(&cell.name) {
        cell.name.clone()
    } else {
        format!("_cell_{}", cell.id.replace('-', "_"))
    }
}

async fn run_sql(state: &Arc<AppState>, cell: &Cell) -> Result<Vec<Output>, String> {
    let engine = state.engine.clone();
    let source = cell.source.clone();
    let name = result_name(cell);
    let info = tauri::async_runtime::spawn_blocking(move || engine.run_sql(&source, &name))
        .await
        .map_err(|e| e.to_string())??;
    drop_objects(state, stale_defs(cell));
    Ok(info
        .map(|i| Output::Table { name: i.name, rows: i.rows, columns: i.columns })
        .into_iter()
        .collect())
}

async fn run_python(state: &Arc<AppState>, cell: &Cell) -> Result<Vec<Output>, String> {
    let sidecar = state.sidecar().ok_or("Python is not running")?;
    let outcome = sidecar.execute(&cell.id, &cell.source).await?;
    if let Some(err) = outcome.error {
        return Err(err);
    }
    let old = state.ws.lock().unwrap().notebook().registered.remove(&cell.id).unwrap_or_default();
    drop_objects(state, old.iter().filter(|n| !outcome.registered.contains(n)).cloned().collect());
    state.ws.lock().unwrap().notebook().registered.insert(cell.id.clone(), outcome.registered);
    Ok(outcome.outputs)
}

/// Drops catalog objects by name, if they still exist.
pub fn drop_objects(state: &AppState, names: Vec<String>) {
    if names.is_empty() {
        return;
    }
    let Ok(objects) = state.engine.own_objects() else { return };
    for name in names {
        let Some((name, kind)) = objects.iter().find(|(n, _)| n.eq_ignore_ascii_case(&name)) else { continue };
        let kind = if kind == "view" { "VIEW" } else { "TABLE" };
        let _ = state.engine.execute(&format!("DROP {kind} IF EXISTS {}", quote_ident(name)));
    }
}
