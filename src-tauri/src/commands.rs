//! Commands the frontend calls. Every mutation returns the fresh notebook snapshot.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::accounts::{self, Account, Profile, Session};
use crate::agent::{self};
use crate::agent_events;
use crate::agent_tools;
use crate::engine::{self, CatalogItem, ChartSpec, ColumnInfo, ColumnProfile, TableInfo, TableQuery};
use crate::history::{Change, Doc};
use crate::notebook::{mark_stale, next_name, Cell, CellKind, CellOutputs, CellState, Notebook, NotebookView};
use crate::project::{self, Project};
use crate::runner;
use crate::session::{AppState, OpenNotebook};
use crate::sidecar::{self, python_version, PythonInfo};
use crate::sql::{self, Analysis};

type S<'a> = State<'a, Arc<AppState>>;
type Cmd<T> = Result<T, String>;

pub const BUSY: &str = "a run is in progress";

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub python: PythonInfo,
    pub project: Option<Project>,
    pub notebook: NotebookView,
    /// The projects opened before, the most recent first.
    pub recent: Vec<String>,
}

/// A project that was opened, and the projects opened before it.
#[derive(Serialize)]
pub struct Opened {
    pub project: Project,
    pub recent: Vec<String>,
}

fn read_settings(app: &AppHandle) -> serde_json::Value {
    app.path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join("settings.json")).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

/// The projects opened before, the most recent first.
fn recent_projects(app: &AppHandle) -> Vec<String> {
    read_settings(app)["recent"]
        .as_array()
        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// Records a project as the most recent one, and returns the list with it in front.
fn remember_project(app: &AppHandle, path: &str) -> Vec<String> {
    let mut recent = vec![path.to_string()];
    recent.extend(recent_projects(app).into_iter().filter(|p| p != path));
    recent.truncate(8);
    write_settings(app, serde_json::json!({ "project": path, "recent": recent }));
    recent
}

/// Replaces the settings file.
fn write_all_settings(app: &AppHandle, settings: &serde_json::Value) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("settings.json"), settings.to_string());
}

/// Writes the settings file, keeping the parts this call does not mention.
pub fn write_settings(app: &AppHandle, changes: serde_json::Value) {
    let mut settings = read_settings(app);
    if let (Some(settings), Some(changes)) = (settings.as_object_mut(), changes.as_object()) {
        for (key, value) in changes {
            settings.insert(key.clone(), value.clone());
        }
    }
    write_all_settings(app, &settings);
}

/// The assistant's settings as an account has them: its own, or, for an account that has not
/// chosen for itself, what the app had before it had accounts. With no account, those are the ones.
fn agent_settings_of(settings: &serde_json::Value, account: Option<&str>) -> agent::AgentSettings {
    let own: Option<agent::AgentSettings> = account.and_then(|id| serde_json::from_value(settings["accounts"][id]["agent"].clone()).ok());
    own.or_else(|| serde_json::from_value(settings["agent"].clone()).ok()).unwrap_or_default()
}

/// Puts an account's assistant settings into the settings. With no account they go where the
/// app kept them before it had accounts. The rest of the settings are left as they were.
fn put_agent_settings(settings: &mut serde_json::Value, account: Option<&str>, value: serde_json::Value) {
    let Some(root) = settings.as_object_mut() else { return };
    let Some(id) = account else {
        root.insert("agent".to_string(), value);
        return;
    };
    let accounts = root.entry("accounts").or_insert_with(|| serde_json::json!({}));
    if let Some(accounts) = accounts.as_object_mut() {
        let own = accounts.entry(id.to_string()).or_insert_with(|| serde_json::json!({}));
        if let Some(own) = own.as_object_mut() {
            own.insert("agent".to_string(), value);
        }
    }
}

/// Takes an account's own settings out of the settings.
fn forget_account(settings: &mut serde_json::Value, id: &str) {
    if let Some(accounts) = settings.get_mut("accounts").and_then(|accounts| accounts.as_object_mut()) {
        accounts.remove(id);
    }
}

/// Drops everything an account set for itself.
fn forget_own_settings(app: &AppHandle, id: &str) {
    let mut settings = read_settings(app);
    forget_account(&mut settings, id);
    write_all_settings(app, &settings);
}

#[tauri::command]
pub fn app_info(app: AppHandle, state: S) -> AppInfo {
    let project = state.ws.lock().unwrap().project.clone();
    AppInfo {
        version: app.package_info().version.to_string(),
        python: state.python.lock().unwrap().clone(),
        project,
        notebook: state.view(),
        recent: recent_projects(&app),
    }
}

// ---- Project and notebooks ----

/// Opens a folder as the project and loads its notebooks.
pub fn open_project(state: &AppState, dir: &Path) -> Cmd<Project> {
    // The workspace is held for the whole switch, so that a run cannot start halfway through
    // and find that the notebook it was running has gone.
    let mut ws = state.ws.lock().unwrap();
    if ws.running {
        return Err(BUSY.to_string());
    }
    let mut project = project::scan(dir)?;
    // The notebooks are read before anything is torn down, so a folder that cannot be read
    // leaves the engine and the notebook that is open as they are.
    let mut opened = Vec::new();
    for name in &project.notebooks {
        let path = dir.join(name);
        let nb = project::load_notebook(&path)?;
        opened.push(OpenNotebook::new(Some(path), stem(name), nb));
    }
    if opened.is_empty() {
        opened.push(OpenNotebook::new(None, "Untitled".to_string(), Notebook::default()));
    }
    state.engine.execute(&format!("SET file_search_path = {}", engine::quote_literal(&dir.to_string_lossy())))?;
    // Nothing from the folder that was open before carries over: its tables and views go with it,
    // and the databases attached to it are let go.
    let old: Vec<String> = state.engine.own_objects()?.into_iter().map(|(name, _)| name).collect();
    runner::drop_objects(state, old);
    for name in state.engine.attached()? {
        let _ = state.engine.execute(&format!("DETACH {}", engine::quote_ident(&name)));
    }
    // Every data file the engine can read is queryable by its name, without a function call.
    for file in &project.files {
        let (Some(view), Some(reader)) = (&file.view, project::reader_for(&file.name)) else { continue };
        let sql = format!("CREATE OR REPLACE VIEW {} AS SELECT * FROM {reader}({})", engine::quote_ident(view), engine::quote_literal(&file.name));
        if let Err(err) = state.engine.execute(&sql) {
            eprintln!("could not register {}: {err}", file.name);
        }
    }
    let connections = project::load_connections(dir);
    for connection in &connections {
        if let Err(err) = attach(state, dir, connection) {
            eprintln!("could not attach {}: {err}", connection.name);
        }
    }
    ws.notebooks = opened;
    ws.active = 0;
    ws.connections = connections;
    project.connections = ws.connections.clone();
    ws.project = Some(project.clone());
    drop(ws);
    // The assistant's conversation belongs to the project that was open, so a turn in
    // flight is stopped and the conversation dropped as the project changes.
    if let Some(agent) = state.agent.get() {
        let _ = agent.use_project();
    }
    state.emit();
    Ok(project)
}

/// Attaches a file database under its name. A relative path is taken from the project folder.
fn attach(state: &AppState, dir: &Path, connection: &project::Connection) -> Cmd<()> {
    let kind = match connection.kind.as_str() {
        "sqlite" => "SQLITE",
        "duckdb" => "DUCKDB",
        other => return Err(format!("unknown connection type {other}")),
    };
    let path = Path::new(&connection.path);
    let path = if path.is_absolute() { path.to_path_buf() } else { dir.join(path) };
    state.engine.execute(&format!("ATTACH {} AS {} (TYPE {kind})", engine::quote_literal(&path.to_string_lossy()), engine::quote_ident(&connection.name)))
}

/// A notebook's name as it is shown: its path inside the project, without the extension.
fn stem(file: &str) -> String {
    file.strip_suffix(".analyzer").unwrap_or(file).to_string()
}

/// The file name for a notebook name, or the reason the name will not do.
fn notebook_file(name: &str) -> Cmd<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("give the notebook a name".to_string());
    }
    if trimmed.starts_with('.') || trimmed.contains(['/', '\\', ':']) {
        return Err("a notebook name cannot contain a path".to_string());
    }
    Ok(if trimmed.ends_with(".analyzer") { trimmed.to_string() } else { format!("{trimmed}.analyzer") })
}

#[tauri::command]
pub fn project_open(app: AppHandle, state: S, path: String) -> Cmd<Opened> {
    let project = open_project(&state, Path::new(&path))?;
    let recent = remember_project(&app, &project.path);
    Ok(Opened { project, recent })
}

#[tauri::command]
pub fn notebook_open(state: S, path: String) -> Cmd<NotebookView> {
    open_notebook(state.inner(), &PathBuf::from(path))
}

/// Opens a notebook, or brings it forward when it is already open.
pub fn open_notebook(state: &AppState, path: &Path) -> Cmd<NotebookView> {
    let path = path.to_path_buf();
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
    let file = notebook_file(&name)?;
    let path = dir.join(&file);
    if path.exists() {
        return Err(format!("{file} already exists"));
    }
    project::save_notebook(&path, &Notebook::default())?;
    ws.notebooks.push(OpenNotebook::new(Some(path), stem(&file), Notebook::default()));
    ws.active = ws.notebooks.len() - 1;
    let mut project = project::scan(&dir)?;
    project.connections = ws.connections.clone();
    ws.project = Some(project);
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

/// Gives the active notebook a file in the project folder and saves it there.
#[tauri::command]
pub fn notebook_save_as(state: S, name: String) -> Cmd<NotebookView> {
    save_as(state.inner(), &name)
}

pub fn save_as(state: &AppState, name: &str) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let dir = ws.project.as_ref().map(|p| PathBuf::from(&p.path)).ok_or("open a project folder first")?;
    let file = notebook_file(name)?;
    let path = dir.join(&file);
    if path.exists() {
        return Err(format!("{file} already exists"));
    }
    {
        let nb = ws.notebook();
        project::save_notebook(&path, &nb.nb)?;
        nb.path = Some(path);
        nb.name = stem(&file);
        nb.dirty = false;
    }
    let mut project = project::scan(&dir)?;
    project.connections = ws.connections.clone();
    ws.project = Some(project);
    drop(ws);
    state.emit();
    Ok(state.view())
}

/// Saves every open notebook that has unsaved changes. A notebook with no file
/// stops the whole save, so nothing is half done.
#[tauri::command]
pub fn notebook_save_all(state: S) -> Cmd<NotebookView> {
    save_all(state.inner())
}

pub fn save_all(state: &AppState) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let unnamed: Vec<String> = ws.notebooks.iter().filter(|n| n.dirty && n.path.is_none()).map(|n| n.name.clone()).collect();
    if !unnamed.is_empty() {
        let verb = if unnamed.len() == 1 { "has" } else { "have" };
        return Err(format!("{} {verb} no file yet; save it with a name first", unnamed.join(", ")));
    }
    for nb in ws.notebooks.iter_mut().filter(|n| n.dirty) {
        if let Some(path) = nb.path.clone() {
            project::save_notebook(&path, &nb.nb)?;
            nb.dirty = false;
        }
    }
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
    close_notebook(state.inner(), index)
}

pub fn close_notebook(state: &AppState, index: usize) -> Cmd<NotebookView> {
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
    // The notebook that was open stays open, unless it was the one that was closed.
    if index < ws.active {
        ws.active -= 1;
    } else if index == ws.active {
        ws.active = ws.active.min(ws.notebooks.len() - 1);
    }
    drop(ws);
    state.emit();
    Ok(state.view())
}

// ---- Cells ----

#[tauri::command]
pub fn cell_add(state: S, kind: CellKind, after: Option<String>, before: Option<String>) -> NotebookView {
    add_cell(state.inner(), kind, after.as_deref(), before.as_deref())
}

/// Adds a cell before `before`, after `after`, or at the end of the notebook.
pub fn add_cell(state: &AppState, kind: CellKind, after: Option<&str>, before: Option<&str>) -> NotebookView {
    {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let doc = Doc::of(&nb.nb);
        let name = match kind {
            CellKind::Sql => next_name(&nb.nb.cells, "q"),
            CellKind::Python => next_name(&nb.nb.cells, "x"),
            _ => String::new(),
        };
        let at = before
            .and_then(|b| nb.index_of(b))
            .or_else(|| after.and_then(|a| nb.index_of(a)).map(|i| i + 1))
            .unwrap_or(nb.nb.cells.len());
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
                sort: "none".to_string(),
                horizontal: false,
                stacked: true,
            });
        }
        nb.nb.cells.insert(at, cell);
        nb.dirty = true;
        nb.refresh();
        nb.history.record(doc, Change::Add, None);
    }
    state.view()
}

#[tauri::command]
pub fn cell_delete(state: S, id: String) -> Cmd<NotebookView> {
    delete_cells(state.inner(), std::slice::from_ref(&id))
}

#[tauri::command]
pub fn cells_delete(state: S, ids: Vec<String>) -> Cmd<NotebookView> {
    delete_cells(state.inner(), &ids)
}

/// Deletes several cells as one step in the history. Cells that are not there are skipped.
pub fn delete_cells(state: &AppState, ids: &[String]) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if !nb.nb.cells.iter().any(|c| wanted.contains(c.id.as_str())) {
        drop(ws);
        return Ok(state.view());
    }
    let doc = Doc::of(&nb.nb);
    // What depends on the cells that are going, worked out while the graph still has them.
    let mut orphaned: Vec<(String, String)> = Vec::new();
    for (index, cell) in nb.nb.cells.iter().enumerate() {
        if !wanted.contains(cell.id.as_str()) {
            continue;
        }
        for dep in nb.graph.downstream(&cell.id).into_iter().filter(|c| c != &cell.id) {
            orphaned.push((dep, format!("cell {} was deleted", index + 1)));
        }
    }
    let mut defs: Vec<String> = Vec::new();
    let mut gone = 0;
    let mut kept = Vec::with_capacity(nb.nb.cells.len());
    for cell in nb.nb.cells.drain(..) {
        if wanted.contains(cell.id.as_str()) {
            defs.extend(cell.analysis.defs.iter().filter(|d| d.import.is_none()).map(|d| d.name.clone()));
            defs.extend(nb.registered.remove(&cell.id).unwrap_or_default());
            gone += 1;
        } else {
            kept.push(cell);
        }
    }
    nb.nb.cells = kept;
    nb.dirty = true;
    nb.refresh();
    nb.history.record_many(doc, Change::Delete, gone);
    for (dep, reason) in orphaned {
        if let Some(c) = nb.cell(&dep) {
            if !matches!(c.state, CellState::Never | CellState::Running) {
                c.state = CellState::Stale;
                c.reason = Some(reason);
            }
        }
    }
    drop(ws);
    runner::drop_objects(state, defs);
    Ok(state.view())
}

/// Moves a cell to `index` in the notebook.
#[tauri::command]
pub fn cell_move(state: S, id: String, index: usize) -> Cmd<NotebookView> {
    move_cell(state.inner(), &id, index)
}

pub fn move_cell(state: &AppState, id: &str, index: usize) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let from = nb.index_of(id).ok_or("no such cell")?;
    let to = index.min(nb.nb.cells.len().saturating_sub(1));
    if to != from {
        let doc = Doc::of(&nb.nb);
        let cell = nb.nb.cells.remove(from);
        nb.nb.cells.insert(to, cell);
        nb.dirty = true;
        nb.history.record(doc, Change::Move, Some(id.to_string()));
    }
    drop(ws);
    Ok(state.view())
}

/// Moves the given cells, as one block, one place up or down.
#[tauri::command]
pub fn cells_move(state: S, ids: Vec<String>, down: bool) -> Cmd<NotebookView> {
    move_cells(state.inner(), &ids, down)
}

/// Moves the given cells, as one block, one place up or down, as one step in the
/// history. Nothing moves when the block is already at that end of the notebook.
pub fn move_cells(state: &AppState, ids: &[String], down: bool) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let picked: Vec<&Cell> = nb.nb.cells.iter().filter(|c| wanted.contains(c.id.as_str())).collect();
    let (Some(first), Some(last)) = (picked.first(), picked.last()) else {
        drop(ws);
        return Ok(state.view());
    };
    let first = nb.index_of(&first.id).unwrap_or(0);
    let last = nb.index_of(&last.id).unwrap_or(0);
    let blocked = if down { last + 1 >= nb.nb.cells.len() } else { first == 0 };
    if blocked {
        drop(ws);
        return Ok(state.view());
    }
    let count = picked.len();
    // With the picked cells out, the block goes before the cell that was above it, or after the one that was below.
    let at = if down { last + 2 - count } else { first - 1 };
    let doc = Doc::of(&nb.nb);
    let mut cells: Vec<Cell> = nb.nb.cells.iter().filter(|c| !wanted.contains(c.id.as_str())).cloned().collect();
    cells.splice(at..at, picked.into_iter().cloned());
    nb.nb.cells = cells;
    nb.dirty = true;
    nb.history.record_many(doc, Change::Move, count);
    drop(ws);
    Ok(state.view())
}

/// Copies a cell, source and chart included, to just below the original.
#[tauri::command]
pub fn cell_duplicate(state: S, id: String) -> Cmd<NotebookView> {
    duplicate_cells(state.inner(), std::slice::from_ref(&id))
}

#[tauri::command]
pub fn cells_duplicate(state: S, ids: Vec<String>) -> Cmd<NotebookView> {
    duplicate_cells(state.inner(), &ids)
}

/// Copies several cells, each one just below its original, as one step in the history.
pub fn duplicate_cells(state: &AppState, ids: &[String]) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let doc = Doc::of(&nb.nb);
    let mut taken: Vec<String> = Vec::new();
    let mut copies: Vec<(usize, Cell)> = Vec::new();
    for cell in nb.nb.cells.iter().filter(|c| wanted.contains(c.id.as_str())) {
        let at = nb.index_of(&cell.id).map(|i| i + 1).unwrap_or(nb.nb.cells.len());
        let mut copy = cell.clone();
        copy.id = uuid::Uuid::new_v4().to_string();
        copy.state = CellState::Never;
        copy.reason = None;
        copy.error = None;
        copy.outputs.clear();
        copy.outputs_rev = 0;
        copy.duration_ms = None;
        copy.prev_defs.clear();
        if copy.kind == CellKind::Sql {
            let stem = if engine::is_identifier(&copy.name) { copy.name.clone() } else { "q".to_string() };
            copy.name = free_name(&nb.nb.cells, &stem, &taken);
            taken.push(copy.name.clone());
            // Analysed afresh, so that the copy's "used to define" list does not hold the original's result name.
            copy.analysis = Analysis::default();
            copy.analyze_sql();
        }
        copies.push((at, copy));
    }
    let count = copies.len();
    // From the bottom up, so that the positions worked out above stay right.
    for (at, copy) in copies.into_iter().rev() {
        nb.nb.cells.insert(at, copy);
    }
    nb.dirty = true;
    nb.refresh();
    nb.history.record_many(doc, Change::Duplicate, count);
    drop(ws);
    Ok(state.view())
}

/// A result name like the stem, with a number, that no cell and no earlier copy has taken.
fn free_name(cells: &[Cell], stem: &str, taken: &[String]) -> String {
    let used: HashSet<&str> = cells.iter().map(|c| c.name.as_str()).chain(taken.iter().map(String::as_str)).collect();
    (1..).map(|n| format!("{stem}{n}")).find(|name| !used.contains(name.as_str())).unwrap_or_default()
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
        let Some(index) = nb.index_of(id) else { return Err("no such cell".to_string()) };
        let kind = nb.nb.cells[index].kind;
        if nb.nb.cells[index].source != source {
            let doc = Doc::of(&nb.nb);
            nb.nb.cells[index].source = source.to_string();
            nb.dirty = true;
            nb.history.record(doc, Change::Source, Some(id.to_string()));
        }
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
    set_name(state.inner(), &id, &name)
}

/// Renames the result of a SQL cell.
pub fn set_name(state: &AppState, id: &str, name: &str) -> Cmd<NotebookView> {
    if !engine::is_identifier(name) {
        return Err("a name starts with a letter or underscore and holds only letters, digits and underscores".to_string());
    }
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let Some(index) = nb.index_of(id) else { return Err("no such cell".to_string()) };
    if nb.nb.cells[index].kind != CellKind::Sql {
        return Err("only SQL cells can be renamed".to_string());
    }
    if nb.nb.cells[index].name != name {
        let doc = Doc::of(&nb.nb);
        nb.nb.cells[index].name = name.to_string();
        nb.nb.cells[index].analyze_sql();
        nb.dirty = true;
        nb.refresh();
        mark_stale(&mut nb.nb.cells, &nb.graph, id, "renamed");
        nb.history.record(doc, Change::Name, Some(id.to_string()));
    }
    drop(ws);
    Ok(state.view())
}

/// Adds a chart cell with its chart already in it, so that one undo takes it away again.
pub fn add_chart_cell(state: &AppState, after: Option<&str>, chart: ChartSpec) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let doc = Doc::of(&nb.nb);
    let at = after
        .and_then(|a| nb.index_of(a))
        .map(|index| index + 1)
        .unwrap_or(nb.nb.cells.len());
    let mut cell = Cell::new(uuid::Uuid::new_v4().to_string(), CellKind::Chart, String::new(), String::new());
    cell.chart = Some(chart);
    cell.analyze_chart();
    nb.nb.cells.insert(at, cell);
    nb.dirty = true;
    nb.refresh();
    nb.history.record(doc, Change::Add, None);
    drop(ws);
    Ok(state.view())
}

#[tauri::command]
pub fn cell_set_chart(state: S, id: String, chart: ChartSpec) -> Cmd<NotebookView> {
    set_chart(state.inner(), &id, chart)
}

/// Puts a chart on a chart cell.
pub fn set_chart(state: &AppState, id: &str, chart: ChartSpec) -> Cmd<NotebookView> {
    let mut ws = state.ws.lock().unwrap();
    let nb = ws.notebook();
    let Some(index) = nb.index_of(id) else { return Err("no such cell".to_string()) };
    if nb.nb.cells[index].kind != CellKind::Chart {
        return Err("not a chart cell".to_string());
    }
    if nb.nb.cells[index].chart.as_ref() != Some(&chart) {
        let doc = Doc::of(&nb.nb);
        nb.nb.cells[index].chart = Some(chart);
        nb.nb.cells[index].analyze_chart();
        nb.dirty = true;
        nb.refresh();
        mark_stale(&mut nb.nb.cells, &nb.graph, id, "edited");
        nb.history.record(doc, Change::Chart, Some(id.to_string()));
    }
    drop(ws);
    Ok(state.view())
}

// ---- Undo and redo ----

#[tauri::command]
pub async fn notebook_undo(state: S<'_>) -> Cmd<NotebookView> {
    step_history(state.inner(), false).await
}

#[tauri::command]
pub async fn notebook_redo(state: S<'_>) -> Cmd<NotebookView> {
    step_history(state.inner(), true).await
}

/// Moves the active notebook one step back or forward in its history.
pub async fn step_history(state: &Arc<AppState>, forward: bool) -> Cmd<NotebookView> {
    let (python, dropped) = {
        let mut ws = state.ws.lock().unwrap();
        if ws.running {
            return Err(BUSY.to_string());
        }
        let nb = ws.notebook();
        let current = Doc::of(&nb.nb);
        let entry = if forward { nb.history.redo(current) } else { nb.history.undo(current) };
        match entry {
            Some(entry) => restore(nb, entry.doc),
            None => (Vec::new(), Vec::new()),
        }
    };
    runner::drop_objects(state, dropped);

    // The kernel analyses Python outside the lock, as an edit does.
    let mut analyses = Vec::new();
    if let Some(sidecar) = state.sidecar() {
        for (id, source) in &python {
            if let Ok(analysis) = sidecar.analyze(source).await {
                analyses.push((id.clone(), source.clone(), analysis));
            }
        }
    }
    {
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        for (id, source, analysis) in analyses {
            if let Some(c) = nb.cell(&id) {
                if c.source == source {
                    apply_python(c, analysis);
                }
            }
        }
        nb.refresh();
    }
    state.emit();
    Ok(state.view())
}

/// Applies a snapshot to an open notebook: cells that are not in it are
/// removed, cells that are missing are put back in the Not run state, and cells
/// whose text or chart differs are marked stale.
/// Returns the Python cells for the caller to re-analyse, and the catalog
/// objects to drop for the cells that were removed.
fn restore(nb: &mut OpenNotebook, doc: Doc) -> (Vec<(String, String)>, Vec<String>) {
    let wanted: HashSet<&str> = doc.cells.iter().map(|c| c.id.as_str()).collect();
    // Cells that depend on a cell that is about to go, worked out while the graph still has it.
    let mut orphans: HashSet<String> = HashSet::new();
    for id in nb.nb.cells.iter().map(|c| c.id.clone()).filter(|id| !wanted.contains(id.as_str())).collect::<Vec<_>>() {
        orphans.extend(nb.graph.downstream(&id).into_iter().filter(|c| c != &id));
    }

    let mut current: HashMap<String, Cell> = nb.nb.cells.drain(..).map(|c| (c.id.clone(), c)).collect();
    let mut dropped = Vec::new();
    let mut changed = Vec::new();
    let mut cells = Vec::with_capacity(doc.cells.len());
    for d in doc.cells {
        cells.push(match current.remove(&d.id) {
            Some(mut cell) => {
                if cell.source != d.source || cell.name != d.name || cell.chart != d.chart {
                    cell.prev_defs = cell.analysis.defs.iter().map(|x| x.name.clone()).collect();
                    cell.name = d.name;
                    cell.source = d.source;
                    cell.chart = d.chart;
                    analyze(&mut cell);
                    changed.push(cell.id.clone());
                }
                cell
            }
            None => {
                let mut cell = Cell::new(d.id, d.kind, d.name, d.source);
                cell.chart = d.chart;
                analyze(&mut cell);
                cell
            }
        });
    }
    for (id, cell) in current {
        dropped.extend(cell.analysis.defs.iter().filter(|d| d.import.is_none()).map(|d| d.name.clone()));
        dropped.extend(nb.registered.remove(&id).unwrap_or_default());
    }

    nb.nb.cells = cells;
    nb.dirty = true;
    nb.refresh();
    for id in &changed {
        mark_stale(&mut nb.nb.cells, &nb.graph, id, "undone");
    }
    for id in &orphans {
        if let Some(c) = nb.nb.cells.iter_mut().find(|c| &c.id == id) {
            if c.kind != CellKind::Markdown && !matches!(c.state, CellState::Never | CellState::Running) {
                c.state = CellState::Stale;
                c.reason = Some("a cell it depended on was removed".to_string());
            }
        }
    }
    let python = nb.nb.cells.iter().filter(|c| c.kind == CellKind::Python).map(|c| (c.id.clone(), c.source.clone())).collect();
    (python, dropped)
}

/// What a cell's source says it defines and uses, for the kinds the app can work out itself.
fn analyze(cell: &mut Cell) {
    match cell.kind {
        CellKind::Sql => cell.analyze_sql(),
        CellKind::Chart => cell.analyze_chart(),
        _ => {}
    }
}

// ---- Running ----

#[tauri::command]
pub fn cell_run(state: S, id: String) -> Cmd<()> {
    start_run(state.inner(), vec![id])
}

/// Runs several cells and what depends on them, as one run.
/// What a cell produced. The snapshot only says which outputs a cell has; this is how they are fetched.
#[tauri::command]
pub fn cell_outputs(state: S, id: String) -> Cmd<CellOutputs> {
    let ws = state.ws.lock().unwrap();
    let cell = ws.notebooks.iter().flat_map(|n| n.nb.cells.iter()).find(|c| c.id == id).ok_or("no such cell")?;
    Ok(CellOutputs { id, rev: cell.outputs_rev, outputs: cell.outputs.clone() })
}

#[tauri::command]
pub fn cells_run(state: S, ids: Vec<String>) -> Cmd<()> {
    start_run(state.inner(), ids)
}

/// Queues a run of `targets` and everything that depends on them.
pub fn start_run(state: &Arc<AppState>, targets: Vec<String>) -> Cmd<()> {
    runner::start(state.clone(), targets).map(|_| ())
}

#[tauri::command]
pub fn run_stale(state: S) -> Cmd<()> {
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
    start_run(state.inner(), ids)
}

#[tauri::command]
pub fn run_all(state: S) -> Cmd<()> {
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
    start_run(state.inner(), ids)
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

// ---- Connections ----

/// Attaches a database to the project. File databases are remembered in the
/// project folder; a Postgres string is used now and not written anywhere.
#[tauri::command]
pub fn connection_add(state: S, kind: String, name: String, path: Option<String>, dsn: Option<String>) -> Cmd<Project> {
    add_connection(state.inner(), &kind, &name, path.as_deref(), dsn.as_deref())
}

pub fn add_connection(state: &AppState, kind: &str, name: &str, path: Option<&str>, dsn: Option<&str>) -> Cmd<Project> {
    if !engine::is_identifier(name) {
        return Err("a connection name starts with a letter or underscore and holds only letters, digits and underscores".to_string());
    }
    let mut ws = state.ws.lock().unwrap();
    let dir = ws.project.as_ref().map(|p| PathBuf::from(&p.path)).ok_or("open a project folder first")?;
    if ws.connections.iter().any(|c| c.name.eq_ignore_ascii_case(name)) {
        return Err(format!("{name} is already connected"));
    }
    match kind {
        "sqlite" | "duckdb" => {
            let path = path.map(str::trim).filter(|p| !p.is_empty()).ok_or("choose a database file")?;
            let connection = project::Connection { name: name.to_string(), kind: kind.to_string(), path: path.to_string() };
            attach(state, &dir, &connection)?;
            ws.connections.push(connection);
            project::save_connections(&dir, &ws.connections)?;
        }
        "postgres" => {
            let dsn = dsn.map(str::trim).filter(|d| !d.is_empty()).ok_or("enter a connection string")?;
            state.engine.execute("INSTALL postgres; LOAD postgres")?;
            state.engine.execute(&format!("ATTACH {} AS {} (TYPE POSTGRES)", engine::quote_literal(dsn), engine::quote_ident(name)))?;
            ws.connections.push(project::Connection { name: name.to_string(), kind: kind.to_string(), path: String::new() });
        }
        other => return Err(format!("unknown connection type {other}")),
    }
    let mut project = project::scan(&dir)?;
    project.connections = ws.connections.clone();
    Ok(project)
}

/// Lets go of a database. Its file is not touched.
#[tauri::command]
pub fn connection_remove(state: S, name: String) -> Cmd<Project> {
    remove_connection(state.inner(), &name)
}

pub fn remove_connection(state: &AppState, name: &str) -> Cmd<Project> {
    let mut ws = state.ws.lock().unwrap();
    let dir = ws.project.as_ref().map(|p| PathBuf::from(&p.path)).ok_or("open a project folder first")?;
    if !ws.connections.iter().any(|c| c.name.eq_ignore_ascii_case(&name)) {
        return Err("no such connection".to_string());
    }
    state.engine.execute(&format!("DETACH {}", engine::quote_ident(&name)))?;
    ws.connections.retain(|c| !c.name.eq_ignore_ascii_case(&name));
    project::save_connections(&dir, &ws.connections)?;
    let mut project = project::scan(&dir)?;
    project.connections = ws.connections.clone();
    Ok(project)
}

/// Creates the Python environment and installs the kernel's packages into it.
/// What the tools print arrives as `python://setup` events.
#[tauri::command]
pub async fn python_setup(app: AppHandle, state: S<'_>) -> Cmd<()> {
    if state.python.lock().unwrap().available {
        return Ok(());
    }
    // A bundled app carries its runtime. Creating one would write inside the app itself.
    if sidecar::resources_dir().is_some() {
        return Err("This copy of the app has no Python runtime. Install the app again.".to_string());
    }
    if state.setting_up.swap(true, Ordering::SeqCst) {
        return Err("Python is already being set up".to_string());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let module_dir = sidecar::module_dir().ok_or("the app cannot find its sidecar folder".to_string())?;
        sidecar::setup_python(&module_dir.join(".venv"), &module_dir.join("requirements.txt"), &|line: &str| {
            let _ = app.emit("python://setup", line);
        })
    })
    .await
    .map_err(|e| e.to_string());
    state.setting_up.store(false, Ordering::SeqCst);
    result?
}

// ---- Files and data ----

#[tauri::command]
pub async fn table_columns(state: S<'_>, name: String) -> Cmd<Vec<ColumnInfo>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.table_columns(&name)).await.map_err(|e| e.to_string())?
}

/// Writes text to a path the user chose in a save dialog.
#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Cmd<()> {
    std::fs::write(&path, contents).map_err(|e| format!("cannot write {path}: {e}"))
}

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

/// What the app can query: the catalog the user browses, and every object of the app's own
/// database, including the ones it keeps to itself.
#[derive(Serialize)]
pub struct Catalog {
    pub items: Vec<CatalogItem>,
    /// The names of the app's own tables and views, the private ones among them.
    pub own: Vec<String>,
}

#[tauri::command]
pub async fn catalog(state: S<'_>) -> Cmd<Catalog> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let items = engine.catalog()?;
        let own = engine.own_objects()?.into_iter().map(|(name, _)| name).collect();
        Ok(Catalog { items, own })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Lets a dev-only script in the webview write to the terminal. See src/dev/probe.ts.
#[tauri::command]
pub fn dev_report(message: String) {
    eprintln!("[ui] {message}");
}

/// Forgets the projects opened before. The project that is open stays open.
#[tauri::command]
pub fn recent_clear(app: AppHandle) -> Vec<String> {
    write_settings(&app, serde_json::json!({ "recent": [] }));
    Vec::new()
}

/// The bytes of the picture at a path, or why it cannot be had.
fn read_picture(path: &str) -> Result<Vec<u8>, String> {
    const LIMIT: u64 = 20 * 1024 * 1024;
    // How large it is is looked at first, so that a huge file is never read into memory.
    let size = std::fs::metadata(path).map_err(|e| format!("cannot read {path}: {e}"))?.len();
    if size > LIMIT {
        return Err("That picture is too large. Choose one under 20 MB.".to_string());
    }
    std::fs::read(path).map_err(|e| format!("cannot read {path}: {e}"))
}

/// The bytes of a picture the user chose for their profile photo.
#[tauri::command]
pub fn image_read(path: String) -> Cmd<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(read_picture(&path)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sql(id: &str, name: &str, source: &str) -> Cell {
        Cell::new(id.to_string(), CellKind::Sql, name.to_string(), source.to_string())
    }

    fn open(cells: Vec<Cell>) -> OpenNotebook {
        OpenNotebook::new(None, "test".to_string(), Notebook { version: 1, cells })
    }

    // ---- Accounts and their settings ----

    fn assistant(model: &str) -> agent::AgentSettings {
        agent::AgentSettings {
            provider: "anthropic".to_string(),
            model: model.to_string(),
            thinking_level: "medium".to_string(),
            permission: "ask-all".to_string(),
        }
    }

    fn model_of(settings: &serde_json::Value, account: Option<&str>) -> String {
        agent_settings_of(settings, account).model
    }

    #[test]
    fn the_assistants_settings_are_an_accounts_own() {
        let mut settings = serde_json::json!({
            "agent": assistant("legacy"),
            "accounts": { "a1": { "agent": assistant("mine") }, "a2": {} },
            "project": "/p",
        });
        assert_eq!(model_of(&settings, Some("a1")), "mine");
        assert_eq!(model_of(&settings, Some("a2")), "legacy", "an account that has not chosen takes what the app had");
        assert_eq!(model_of(&settings, Some("a3")), "legacy");
        assert_eq!(model_of(&settings, None), "legacy", "with nobody signed in nothing changes");

        put_agent_settings(&mut settings, Some("a2"), serde_json::to_value(assistant("a2s")).unwrap());
        put_agent_settings(&mut settings, Some("a1"), serde_json::to_value(assistant("a1s")).unwrap());
        assert_eq!(model_of(&settings, Some("a1")), "a1s");
        assert_eq!(model_of(&settings, Some("a2")), "a2s");
        assert_eq!(model_of(&settings, None), "legacy", "what the app had is left as it was");
        assert_eq!(settings["accounts"]["a1"]["agent"]["model"], "a1s");
        assert_eq!(settings["project"], "/p", "the rest of the settings is left as it was");

        forget_account(&mut settings, "a1");
        assert_eq!(model_of(&settings, Some("a1")), "legacy");
        assert_eq!(model_of(&settings, Some("a2")), "a2s", "another account keeps its own");
    }

    #[test]
    fn with_nobody_signed_in_the_assistants_settings_go_where_they_always_did() {
        let mut settings = serde_json::json!({ "accounts": { "a1": { "agent": assistant("mine") } } });
        put_agent_settings(&mut settings, None, serde_json::to_value(assistant("shared")).unwrap());
        assert_eq!(settings["agent"]["model"], "shared");
        assert_eq!(model_of(&settings, None), "shared");
        assert_eq!(model_of(&settings, Some("a1")), "mine");
    }

    #[test]
    fn assistant_settings_that_are_not_ones_are_passed_over() {
        let empty = serde_json::json!({});
        assert_eq!(model_of(&empty, Some("a1")), agent::AgentSettings::default().model);
        assert_eq!(model_of(&empty, None), agent::AgentSettings::default().model);

        // A part that was written without the rest takes the defaults for what is missing.
        let part = serde_json::json!({ "accounts": { "a1": { "agent": { "model": "only-this" } } } });
        let mut expected = serde_json::to_value(agent::AgentSettings::default()).unwrap();
        expected["model"] = "only-this".into();
        assert_eq!(serde_json::to_value(agent_settings_of(&part, Some("a1"))).unwrap(), expected);

        // One that cannot be read at all is not an account's choice.
        let broken = serde_json::json!({ "agent": assistant("legacy"), "accounts": { "a1": { "agent": "not settings" } } });
        assert_eq!(model_of(&broken, Some("a1")), "legacy");
    }

    /// A folder of its own for a test that needs files.
    fn temp_dir(what: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("analyzer-{what}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_picture_is_read_as_its_bytes() {
        let dir = temp_dir("image");
        let path = dir.join("photo.png");
        let bytes = vec![0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10];
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(read_picture(path.to_str().unwrap()).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_picture_that_is_too_large_is_refused_without_being_read() {
        let dir = temp_dir("large");
        let path = dir.join("big.png");
        // A file that is mostly holes: twenty-one megabytes on disk, and nothing to read.
        std::fs::File::create(&path).unwrap().set_len(21 * 1024 * 1024).unwrap();
        let Err(err) = read_picture(path.to_str().unwrap()) else {
            panic!("a picture of 21 MB was read");
        };
        assert_eq!(err, "That picture is too large. Choose one under 20 MB.");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_picture_that_is_not_there_says_so() {
        let Err(err) = read_picture("/no/such/picture.png") else {
            panic!("a picture that is not there was read");
        };
        assert!(err.starts_with("cannot read /no/such/picture.png:"), "{err}");
    }

    fn ids(nb: &OpenNotebook) -> Vec<&str> {
        nb.nb.cells.iter().map(|c| c.id.as_str()).collect()
    }

    #[test]
    fn restore_puts_a_deleted_cell_back() {
        let mut nb = open(vec![sql("a", "q1", "SELECT 1 AS x"), sql("b", "q2", "SELECT * FROM q1")]);
        let doc = Doc::of(&nb.nb);
        nb.nb.cells.remove(0);
        nb.refresh();

        let (python, dropped) = restore(&mut nb, doc);
        assert_eq!(ids(&nb), ["a", "b"]);
        assert_eq!(nb.nb.cells[0].state, CellState::Never, "a cell that comes back has not been run");
        assert_eq!(nb.nb.cells[0].analysis.defs.len(), 1, "its SQL is analysed again");
        assert!(python.is_empty() && dropped.is_empty());
    }

    #[test]
    fn restore_drops_a_cell_added_since() {
        let mut nb = open(vec![sql("a", "q1", "SELECT 1 AS x")]);
        let doc = Doc::of(&nb.nb);
        nb.nb.cells.push(sql("b", "q2", "SELECT 2 AS y"));
        analyze(&mut nb.nb.cells[1]);
        nb.refresh();

        let (_, dropped) = restore(&mut nb, doc);
        assert_eq!(ids(&nb), ["a"]);
        assert_eq!(dropped, ["q2"], "the catalog is told to drop what the added cell would have defined");
    }

    #[test]
    fn restore_marks_a_changed_cell_and_its_dependents_stale() {
        let mut nb = open(vec![sql("a", "q1", "SELECT 1 AS x"), sql("b", "q2", "SELECT * FROM q1")]);
        for c in &mut nb.nb.cells {
            c.state = CellState::Ok;
        }
        let doc = Doc::of(&nb.nb);
        nb.nb.cells[0].source = "SELECT 2 AS x".to_string();
        nb.refresh();

        restore(&mut nb, doc);
        assert_eq!(nb.nb.cells[0].source, "SELECT 1 AS x");
        assert_eq!(nb.nb.cells[0].state, CellState::Stale);
        assert_eq!(nb.nb.cells[1].state, CellState::Stale);
        assert_eq!(nb.nb.cells[1].reason.as_deref(), Some("depends on cell 1"));
    }

    #[test]
    fn restore_marks_cells_that_lost_a_dependency() {
        let mut nb = open(vec![sql("a", "q1", "SELECT 1 AS x"), sql("b", "q2", "SELECT * FROM q1")]);
        for c in &mut nb.nb.cells {
            c.state = CellState::Ok;
        }
        let doc = Doc::of(&nb.nb);

        // b was added after the snapshot and depends on a, which stays.
        nb.nb.cells.push(sql("c", "q3", "SELECT * FROM q1"));
        nb.nb.cells[2].state = CellState::Ok;
        nb.refresh();
        restore(&mut nb, doc);

        assert_eq!(ids(&nb), ["a", "b"]);
        assert_eq!(nb.nb.cells[1].state, CellState::Ok, "b still has what it depends on");
    }

    #[test]
    fn restore_stales_a_dependent_of_a_removed_cell() {
        let mut nb = open(vec![sql("a", "q1", "SELECT 1 AS x"), sql("b", "q2", "SELECT * FROM q1")]);
        for c in &mut nb.nb.cells {
            c.state = CellState::Ok;
        }
        // The snapshot has only b, with the same source: a goes, and b loses what it reads.
        let doc = Doc { cells: vec![crate::history::DocCell::of(&nb.nb.cells[1])] };

        restore(&mut nb, doc);
        assert_eq!(ids(&nb), ["b"]);
        assert_eq!(nb.nb.cells[0].state, CellState::Stale);
        assert_eq!(nb.nb.cells[0].reason.as_deref(), Some("a cell it depended on was removed"));
    }

    #[test]
    fn notebook_file_rejects_paths_and_empty_names() {
        assert_eq!(notebook_file(" sales ").unwrap(), "sales.analyzer");
        assert_eq!(notebook_file("sales.analyzer").unwrap(), "sales.analyzer");
        assert!(notebook_file("  ").is_err());
        assert!(notebook_file("a/b").is_err());
        assert!(notebook_file(".hidden").is_err());
    }
}

// ---- Accounts ----

fn data_dir(app: &AppHandle) -> Cmd<PathBuf> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn signed_in() -> Cmd<Session> {
    accounts::current().ok_or_else(|| "Sign in to continue.".to_string())
}

/// Starts the session for an account, and writes it down when the user asked to stay signed in.
fn start_session(app: &AppHandle, account: Account, remember: bool) -> Session {
    let session = accounts::sign_in(account);
    let kept = if remember { serde_json::json!({ "account": session.account.id, "since": session.since }) } else { serde_json::Value::Null };
    write_settings(app, serde_json::json!({ "session": kept }));
    session
}

/// Ends the session, and forgets the account that was remembered.
fn end_session(app: &AppHandle) {
    // Nothing of the account that is leaving stays in the assistant: not its conversation,
    // not its key, not a turn that is still running.
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        if let Some(agent) = state.agent.get() {
            agent.sign_out();
        }
    }
    accounts::sign_out();
    write_settings(app, serde_json::json!({ "session": null }));
}

/// Who is signed in, if anyone.
#[tauri::command]
pub fn auth_current() -> Option<Session> {
    accounts::current()
}

#[tauri::command]
pub async fn auth_register(app: AppHandle, name: String, email: String, password: String, remember: bool) -> Cmd<Session> {
    let dir = data_dir(&app)?;
    // Hashing a password takes a moment, and belongs off the thread that draws the window.
    let account = tauri::async_runtime::spawn_blocking(move || accounts::register(&dir, &name, &email, &password))
        .await
        .map_err(|e| e.to_string())??;
    Ok(start_session(&app, account, remember))
}

#[tauri::command]
pub async fn auth_login(app: AppHandle, email: String, password: String, remember: bool) -> Cmd<Session> {
    let dir = data_dir(&app)?;
    let account = tauri::async_runtime::spawn_blocking(move || accounts::login(&dir, &email, &password))
        .await
        .map_err(|e| e.to_string())??;
    Ok(start_session(&app, account, remember))
}

#[tauri::command]
pub fn auth_logout(app: AppHandle) {
    end_session(&app);
}

/// Removes an account whose password is lost, so that it can be created again. Its notebooks
/// and data are not touched.
#[tauri::command]
pub fn auth_account_reset(app: AppHandle, email: String) -> Cmd<()> {
    let dir = data_dir(&app)?;
    let account = accounts::find_by_email(&dir, &email).ok_or_else(|| "There is no account with that email on this Mac.".to_string())?;
    accounts::delete(&dir, &account.id)?;
    forget_own_settings(&app, &account.id);
    Ok(())
}

/// Saves the signed-in account's profile.
#[tauri::command]
pub async fn auth_profile_update(app: AppHandle, profile: Profile) -> Cmd<Session> {
    let id = signed_in()?.account.id;
    let dir = data_dir(&app)?;
    let account = tauri::async_runtime::spawn_blocking(move || accounts::update_profile(&dir, &id, &profile))
        .await
        .map_err(|e| e.to_string())??;
    accounts::refresh(account).ok_or_else(|| "Sign in to continue.".to_string())
}

#[tauri::command]
pub async fn auth_password_change(app: AppHandle, current: String, next: String) -> Cmd<()> {
    let id = signed_in()?.account.id;
    let dir = data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || accounts::change_password(&dir, &id, &current, &next))
        .await
        .map_err(|e| e.to_string())?
}

/// Removes the signed-in account from this machine, and signs it out.
#[tauri::command]
pub fn auth_account_delete(app: AppHandle) -> Cmd<()> {
    let id = signed_in()?.account.id;
    accounts::delete(&data_dir(&app)?, &id)?;
    forget_own_settings(&app, &id);
    end_session(&app);
    Ok(())
}

// ---- The assistant ----

/// The assistant's process, when the app has one.
fn assistant(state: &AppState) -> Cmd<&Arc<agent::AgentSidecar>> {
    state.agent.get().ok_or_else(|| "the assistant is not available".to_string())
}

/// What the pane needs to know about the assistant.
#[tauri::command]
pub fn agent_status(state: S) -> agent::AgentStatus {
    state.agent.get().map(|agent| agent.status()).unwrap_or_default()
}

/// The assistant's settings: which provider and model it talks to. Each account has its own.
#[tauri::command]
pub fn agent_settings_get(app: AppHandle) -> agent::AgentSettings {
    agent_settings_of(&read_settings(&app), accounts::current().map(|session| session.account.id).as_deref())
}

/// Points the assistant at a model. The key is not here; it lives in the keychain.
#[tauri::command]
pub fn agent_settings_set(app: AppHandle, state: S, settings: agent::AgentSettings) -> agent::AgentSettings {
    let mut all = read_settings(&app);
    put_agent_settings(&mut all, accounts::current().map(|session| session.account.id).as_deref(), serde_json::to_value(&settings).unwrap_or_default());
    write_all_settings(&app, &all);
    if let Some(agent) = state.agent.get() {
        agent.set_permission(&settings.permission);
    }
    settings
}

/// The keychain entry for the assistant's key, kept apart for each account.
fn agent_key_entry(provider: &str) -> String {
    agent::key_entry(accounts::current().map(|session| session.account.id).as_deref(), provider)
}

/// Stores the API key in the operating system's keychain.
#[tauri::command]
pub fn agent_key_set(provider: String, key: String) -> Cmd<()> {
    agent::set_key(&agent_key_entry(&provider), &key)
}

/// Forgets the API key.
#[tauri::command]
pub fn agent_key_delete(provider: String) -> Cmd<()> {
    agent::delete_key(&agent_key_entry(&provider))
}

/// Whether there is a key for a provider. The key itself never leaves the keychain.
#[tauri::command]
pub fn agent_key_has(provider: String) -> bool {
    agent::has_key(&agent_key_entry(&provider))
}

/// The tools the assistant can use.
#[tauri::command]
pub fn agent_tools() -> Vec<serde_json::Value> {
    agent_tools::describe()
}

/// Which tools are turned off for the project that is open.
#[tauri::command]
pub fn agent_policy_get(state: S) -> agent::AgentPolicy {
    state.agent.get().map(|agent| agent.policy()).unwrap_or_default()
}

/// Turns tools on or off for the project that is open.
#[tauri::command]
pub fn agent_policy_set(state: S, policy: agent::AgentPolicy) -> Cmd<agent::AgentPolicy> {
    let agent = assistant(&state)?;
    agent.set_policy(policy)?;
    Ok(agent.policy())
}

/// Sends a message to the assistant and returns the id of the turn.
#[tauri::command]
pub async fn agent_prompt(app: AppHandle, state: S<'_>, text: String, attachments: Vec<agent::AgentAttachment>) -> Cmd<String> {
    let agent = Arc::clone(assistant(&state)?);
    let state = Arc::clone(state.inner());
    // Starting the assistant and reading the state of the notebook can take seconds, so
    // neither is done on the thread that draws the window.
    tauri::async_runtime::spawn_blocking(move || {
        prepare(&app, &agent)?;
        let request_id = uuid::Uuid::new_v4().to_string();
        let context = agent_tools::context_block(&state, &attachments);
        agent.prompt(&request_id, &text, &context)?;
        Ok(request_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The user's answer to an operation that is waiting for permission.
#[tauri::command]
pub async fn agent_approve(state: S<'_>, call_id: String, approved: bool) -> Cmd<()> {
    assistant(&state)?.approve(&call_id, approved).await
}

/// The user's answer to a question.
#[tauri::command]
pub async fn agent_answer(state: S<'_>, call_id: String, text: String) -> Cmd<()> {
    assistant(&state)?.answer(&call_id, &text).await
}

/// Stops the turn in flight.
#[tauri::command]
pub fn agent_abort(state: S) -> Cmd<()> {
    assistant(&state)?.abort();
    Ok(())
}

/// Interrupts the turn with a new instruction.
#[tauri::command]
pub fn agent_steer(state: S, text: String) -> Cmd<()> {
    assistant(&state)?.steer(&text)
}

/// The conversations that were had in the project that is open, newest first.
#[tauri::command]
pub fn agent_sessions(state: S) -> Vec<agent::AgentSession> {
    state.agent.get().map(|agent| agent.sessions()).unwrap_or_default()
}

/// Opens a conversation the assistant had before.
#[tauri::command]
pub async fn agent_session_open(app: AppHandle, state: S<'_>, id: String) -> Cmd<()> {
    let agent = Arc::clone(assistant(&state)?);
    // Starting the assistant can take seconds, so it is not done on the thread that draws
    // the window.
    tauri::async_runtime::spawn_blocking(move || {
        prepare(&app, &agent)?;
        agent.open_session(&id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Starts a new conversation.
#[tauri::command]
pub fn agent_session_new(state: S) -> Cmd<()> {
    if let Some(agent) = state.agent.get() {
        agent.new_session()?;
    }
    agent_events::emit_session("", &[]);
    Ok(())
}

/// Forgets a conversation.
#[tauri::command]
pub fn agent_session_delete(state: S, id: String) -> Cmd<()> {
    assistant(&state)?.delete_session(&id)
}

/// Starts the assistant, points it at the model, and tells it what it may use.
fn prepare(app: &AppHandle, agent: &Arc<agent::AgentSidecar>) -> Result<(), String> {
    let was_online = agent.status().state == "online";
    if !was_online {
        let script = agent::script_path().ok_or(
            "the assistant's program is missing. Build it with `pnpm --filter analyzer-agent build`.".to_string(),
        )?;
        agent.start(&script, &agent::node_path())?;
        agent_events::emit_status(&agent.status());
    }
    let settings = agent_settings_get(app.clone());
    agent.set_permission(&settings.permission);
    agent.use_project()?;
    agent.configure(&settings, agent::get_key(&agent_key_entry(&settings.provider)))?;
    // A sidecar that has just been started remembers nothing. It picks up the
    // conversation that was in use, so that a restart does not lose the thread.
    if !was_online {
        if let Some(id) = agent.current_session() {
            let _ = agent.open_session(&id);
        }
    }
    agent.send_catalogue()
}
