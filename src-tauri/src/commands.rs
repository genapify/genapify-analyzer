//! Commands the frontend calls. Every mutation returns the fresh notebook snapshot.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::engine::{self, CatalogItem, ChartSpec, ColumnProfile, TableInfo, TableQuery};
use crate::notebook::{mark_stale, next_name, Cell, CellKind, CellState, Notebook, NotebookView};
use crate::project::{self, Project};
use crate::runner;
use crate::session::{AppState, OpenNotebook};
use crate::sidecar::{self, python_version, PythonInfo};
use crate::sql::{self, Analysis};

type S<'a> = State<'a, Arc<AppState>>;
type Cmd<T> = Result<T, String>;

const BUSY: &str = "a run is in progress";

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub python: PythonInfo,
    pub project: Option<Project>,
    pub notebook: NotebookView,
}

#[tauri::command]
pub fn app_info(app: AppHandle, state: S) -> AppInfo {
    let project = state.ws.lock().unwrap().project.clone();
    AppInfo {
        version: app.package_info().version.to_string(),
        python: state.python.lock().unwrap().clone(),
        project,
        notebook: state.view(),
    }
}

// ---- Project and notebooks ----

/// Opens a folder as the project and loads its notebooks.
pub fn open_project(state: &AppState, dir: &Path) -> Cmd<Project> {
    let project = project::scan(dir)?;
    state.engine.execute(&format!("SET file_search_path = {}", engine::quote_literal(&dir.to_string_lossy())))?;
    let mut opened = Vec::new();
    for name in &project.notebooks {
        let path = dir.join(name);
        let nb = project::load_notebook(&path)?;
        opened.push(OpenNotebook::new(Some(path), stem(name), nb));
    }
    if opened.is_empty() {
        opened.push(OpenNotebook::new(None, "Untitled".to_string(), Notebook::default()));
    }
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    ws.notebooks = opened;
    ws.active = 0;
    ws.project = Some(project.clone());
    drop(ws);
    state.emit();
    Ok(project)
}

fn stem(file: &str) -> String {
    Path::new(file).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| file.to_string())
}

#[tauri::command]
pub fn project_open(app: AppHandle, state: S, path: String) -> Cmd<Project> {
    let project = open_project(&state, Path::new(&path))?;
    if let Ok(data) = app.path().app_data_dir() {
        let _ = std::fs::create_dir_all(&data);
        let _ = std::fs::write(data.join("settings.json"), serde_json::json!({ "project": project.path }).to_string());
    }
    Ok(project)
}

#[tauri::command]
pub fn notebook_open(state: S, path: String) -> Cmd<NotebookView> {
    let path = PathBuf::from(path);
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    if let Some(i) = ws.notebooks.iter().position(|n| n.path.as_deref() == Some(path.as_path())) {
        ws.active = i;
    } else {
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let nb = project::load_notebook(&path)?;
        ws.notebooks.push(OpenNotebook::new(Some(path), stem(&name), nb));
        ws.active = ws.notebooks.len() - 1;
    }
    drop(ws);
    state.emit();
    Ok(state.view())
}

#[tauri::command]
pub fn notebook_create(state: S, name: String) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    let dir = ws.project.as_ref().map(|p| PathBuf::from(&p.path)).ok_or("open a project folder first")?;
    let file = if name.ends_with(".analyzer") { name } else { format!("{name}.analyzer") };
    let path = dir.join(&file);
    if path.exists() {
        return Err(format!("{file} already exists"));
    }
    project::save_notebook(&path, &Notebook::default())?;
    ws.notebooks.push(OpenNotebook::new(Some(path), stem(&file), Notebook::default()));
    ws.active = ws.notebooks.len() - 1;
    ws.project = Some(project::scan(&dir)?);
    drop(ws);
    state.emit();
    Ok(state.view())
}

#[tauri::command]
pub fn notebook_save(state: S) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let path = nb.path.clone().ok_or("this notebook has no file yet")?;
    project::save_notebook(&path, &nb.nb)?;
    nb.dirty = false;
    drop(ws);
    Ok(state.view())
}

#[tauri::command]
pub fn notebook_activate(state: S, index: usize) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    if index >= ws.notebooks.len() {
        return Err("no such notebook".to_string());
    }
    ws.active = index;
    drop(ws);
    state.emit();
    Ok(state.view())
}

#[tauri::command]
pub fn notebook_close(state: S, index: usize) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    if index >= ws.notebooks.len() {
        return Err("no such notebook".to_string());
    }
    ws.notebooks.remove(index);
    if ws.notebooks.is_empty() {
        ws.notebooks.push(OpenNotebook::new(None, "Untitled".to_string(), Notebook::default()));
    }
    ws.active = ws.active.min(ws.notebooks.len() - 1);
    drop(ws);
    state.emit();
    Ok(state.view())
}

// ---- Cells ----

#[tauri::command]
pub fn cell_add(state: S, kind: CellKind, after: Option<String>) -> NotebookView {
    add_cell(&state, kind, after)
}

/// Adds a cell after `after`, or at the end of the notebook.
pub fn add_cell(state: &AppState, kind: CellKind, after: Option<String>) -> NotebookView {
    {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let name = match kind {
            CellKind::Sql => next_name(&nb.nb.cells, "q"),
            CellKind::Python => next_name(&nb.nb.cells, "x"),
            _ => String::new(),
        };
        let at = after.as_deref().and_then(|a| nb.index_of(a)).map(|i| i + 1).unwrap_or(nb.nb.cells.len());
        let mut cell = Cell::new(uuid::Uuid::new_v4().to_string(), kind, name, String::new());
        if kind == CellKind::Chart {
            cell.chart = Some(ChartSpec {
                source: String::new(),
                mark: "bar".to_string(),
                x: String::new(),
                y: None,
                color: None,
                aggregate: "none".to_string(),
                time_unit: None,
                title: None,
            });
        }
        nb.nb.cells.insert(at, cell);
        nb.dirty = true;
        nb.refresh();
    }
    state.view()
}

#[tauri::command]
pub fn cell_delete(state: S, id: String) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let Some(index) = nb.index_of(&id) else { return Err("no such cell".to_string()) };
    let number = index + 1;
    let dependents: Vec<String> = nb.graph.downstream(&id).into_iter().filter(|c| c != &id).collect();
    let cell = nb.nb.cells.remove(index);
    let mut defs: Vec<String> = cell.analysis.defs.iter().filter(|d| d.import.is_none()).map(|d| d.name.clone()).collect();
    defs.extend(nb.registered.remove(&id).unwrap_or_default());
    nb.dirty = true;
    nb.refresh();
    for dep in &dependents {
        if let Some(c) = nb.cell(dep) {
            if !matches!(c.state, CellState::Never | CellState::Running) {
                c.state = CellState::Stale;
                c.reason = Some(format!("cell {number} was deleted"));
            }
        }
    }
    drop(ws);
    runner::drop_objects(&state, defs);
    Ok(state.view())
}

#[tauri::command]
pub fn cell_move(state: S, id: String, index: usize) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let from = nb.index_of(&id).ok_or("no such cell")?;
    let cell = nb.nb.cells.remove(from);
    let to = index.min(nb.nb.cells.len());
    nb.nb.cells.insert(to, cell);
    nb.dirty = true;
    drop(ws);
    Ok(state.view())
}

#[tauri::command]
pub async fn cell_set_source(state: S<'_>, id: String, source: String) -> Cmd<NotebookView> {
    set_source(state.inner(), &id, &source).await
}

/// Replaces a cell's source, re-analyses it, and marks it and its dependents stale.
pub async fn set_source(state: &Arc<AppState>, id: &str, source: &str) -> Cmd<NotebookView> {
    let kind = {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let Some(c) = nb.cell(id) else { return Err("no such cell".to_string()) };
        let kind = c.kind;
        c.source = source.to_string();
        nb.dirty = true;
        kind
    };
    let analysis = match (kind, state.sidecar()) {
        (CellKind::Python, Some(sidecar)) => sidecar.analyze(source).await.ok(),
        _ => None,
    };
    {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let Some(c) = nb.cell(id) else { return Err("no such cell".to_string()) };
        // A newer edit may have landed while the kernel was analysing; that edit applies its own result.
        if c.source == source {
            match kind {
                CellKind::Sql => c.analyze_sql(),
                CellKind::Python => match analysis {
                    Some(a) => apply_python(c, a),
                    None => c.analysis = Analysis { error: Some("Python is not running".to_string()), ..Default::default() },
                },
                _ => {}
            }
            nb.refresh();
            mark_stale(&mut nb.nb.cells, &nb.graph, id, "edited");
        }
    }
    Ok(state.view())
}

fn apply_python(cell: &mut Cell, mut analysis: Analysis) {
    for query in &analysis.sql {
        analysis.uses.extend(sql::analyze(query).analysis.uses);
    }
    analysis.uses.sort();
    analysis.uses.dedup();
    cell.name = analysis
        .defs
        .iter()
        .find(|d| d.import.is_none())
        .or_else(|| analysis.defs.first())
        .map(|d| d.name.clone())
        .unwrap_or_default();
    cell.analysis = analysis;
}

/// Asks the kernel to analyse every Python cell in the active notebook.
pub async fn analyze_python(state: Arc<AppState>) {
    let Some(sidecar) = state.sidecar() else { return };
    let cells: Vec<(String, String)> = {
        let mut ws = state.ws.lock().unwrap();
        ws.notebook().nb.cells.iter().filter(|c| c.kind == CellKind::Python).map(|c| (c.id.clone(), c.source.clone())).collect()
    };
    for (id, source) in cells {
        let Ok(analysis) = sidecar.analyze(&source).await else { continue };
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        if let Some(c) = nb.cell(&id) {
            if c.source == source {
                apply_python(c, analysis);
            }
        }
        nb.refresh();
    }
    state.emit();
}

#[tauri::command]
pub fn cell_set_name(state: S, id: String, name: String) -> Cmd<NotebookView> {
    if !engine::is_identifier(&name) {
        return Err("a name starts with a letter or underscore and holds only letters, digits and underscores".to_string());
    }
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let Some(c) = nb.cell(&id) else { return Err("no such cell".to_string()) };
    if c.kind != CellKind::Sql {
        return Err("only SQL cells can be renamed".to_string());
    }
    c.name = name;
    c.analyze_sql();
    nb.dirty = true;
    nb.refresh();
    mark_stale(&mut nb.nb.cells, &nb.graph, &id, "renamed");
    drop(ws);
    Ok(state.view())
}

#[tauri::command]
pub fn cell_set_chart(state: S, id: String, chart: ChartSpec) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let Some(c) = nb.cell(&id) else { return Err("no such cell".to_string()) };
    if c.kind != CellKind::Chart {
        return Err("not a chart cell".to_string());
    }
    c.chart = Some(chart);
    c.analyze_chart();
    nb.dirty = true;
    nb.refresh();
    mark_stale(&mut nb.nb.cells, &nb.graph, &id, "edited");
    drop(ws);
    Ok(state.view())
}

// ---- Running ----

#[tauri::command]
pub fn cell_run(state: S, id: String) {
    start_run(state.inner(), vec![id]);
}

/// Queues a run of `targets` and everything that depends on them.
pub fn start_run(state: &Arc<AppState>, targets: Vec<String>) {
    runner::start(state.clone(), targets);
}

#[tauri::command]
pub fn run_stale(state: S) {
    let ids = state
        .ws
        .lock()
        .unwrap()
        .notebook()
        .nb
        .cells
        .iter()
        .filter(|c| c.state == CellState::Stale)
        .map(|c| c.id.clone())
        .collect();
    start_run(state.inner(), ids);
}

#[tauri::command]
pub fn run_all(state: S) {
    let ids = state
        .ws
        .lock()
        .unwrap()
        .notebook()
        .nb
        .cells
        .iter()
        .filter(|c| c.kind != CellKind::Markdown)
        .map(|c| c.id.clone())
        .collect();
    start_run(state.inner(), ids);
}

#[tauri::command]
pub fn run_stop(state: S) {
    stop_run(&state);
}

/// Asks the engine and the kernel to abort, and marks the current run as stopped.
pub fn stop_run(state: &AppState) {
    state.ws.lock().unwrap().cancel.store(true, Ordering::SeqCst);
    state.engine.interrupt();
    if let Some(sidecar) = state.sidecar() {
        sidecar.interrupt();
    }
}

#[tauri::command]
pub fn kernel_restart(state: S) -> Cmd<()> {
    if state.ws.lock().unwrap().running {
        return Err(BUSY.to_string());
    }
    let sidecar = state.sidecar().ok_or("Python is not available")?;
    let (python, module_dir) = sidecar::resolve_python().ok_or("Python runtime not found")?;
    sidecar.start(&python, &module_dir, &state.data_addr)?;
    *state.python.lock().unwrap() = PythonInfo {
        available: true,
        version: python_version(&python),
        path: Some(python.to_string_lossy().to_string()),
        error: None,
    };
    let names: Vec<String> = {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let names = nb.registered.values().flatten().cloned().collect();
        nb.registered.clear();
        for c in &mut nb.nb.cells {
            if c.kind == CellKind::Python && c.state != CellState::Never {
                c.state = CellState::Stale;
                c.reason = Some("kernel restarted".to_string());
            }
        }
        names
    };
    runner::drop_objects(&state, names);
    state.emit();
    Ok(())
}

/// Lets a dev-only script in the webview write to the terminal. See src/dev/probe.ts.
#[tauri::command]
pub fn dev_report(message: String) {
    eprintln!("[ui] {message}");
}

// ---- Data ----

#[tauri::command]
pub async fn table_fetch(state: S<'_>, query: TableQuery) -> Cmd<tauri::ipc::Response> {
    let engine = state.engine.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let (schema, batches) = engine.fetch(&query)?;
        engine::to_ipc(&schema, &batches)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn table_count(state: S<'_>, query: TableQuery) -> Cmd<u64> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.count(&query)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn chart_data(state: S<'_>, spec: ChartSpec) -> Cmd<tauri::ipc::Response> {
    let engine = state.engine.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let (schema, batches) = engine.chart_data(&spec)?;
        engine::to_ipc(&schema, &batches)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn table_info(state: S<'_>, name: String) -> Cmd<TableInfo> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.table_info(&name)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn table_profile(state: S<'_>, name: String) -> Cmd<Vec<ColumnProfile>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.profile(&name)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog(state: S<'_>) -> Cmd<Vec<CatalogItem>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.catalog()).await.map_err(|e| e.to_string())?
}
