//! Application state: the workspace, the engine and the kernel.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::engine::Engine;
use crate::history::{Change, Entry, History};
use crate::notebook::{build_graph, Cell, CellKind, CellState, CellView, Graph, HistoryLabel, Notebook, NotebookTab, NotebookView};
use crate::project::{Connection, Project};
use crate::sidecar::{PythonInfo, Sidecar};

pub struct OpenNotebook {
    pub path: Option<PathBuf>,
    pub name: String,
    pub nb: Notebook,
    pub dirty: bool,
    pub graph: Graph,
    /// Tables each Python cell currently exposes to the engine.
    pub registered: HashMap<String, Vec<String>>,
    pub history: History,
}

impl OpenNotebook {
    pub fn new(path: Option<PathBuf>, name: String, mut nb: Notebook) -> Self {
        for c in &mut nb.cells {
            match c.kind {
                CellKind::Sql => c.analyze_sql(),
                CellKind::Chart => c.analyze_chart(),
                _ => {}
            }
        }
        let mut open = OpenNotebook {
            path,
            name,
            nb,
            dirty: false,
            graph: Graph::default(),
            registered: HashMap::new(),
            history: History::default(),
        };
        open.refresh();
        open
    }

    /// Rebuilds the graph and records any static problem on the cells it concerns.
    pub fn refresh(&mut self) {
        self.graph = build_graph(&self.nb.cells);
        for c in &mut self.nb.cells {
            let found = self.graph.problems.get(&c.id).cloned();
            let problem = found
                .or_else(|| c.analysis.error.clone())
                .or_else(|| (!c.analysis.errors.is_empty()).then(|| c.analysis.errors.join("; ")));
            c.problem = problem;
        }
    }

    pub fn cell(&mut self, id: &str) -> Option<&mut Cell> {
        self.nb.cells.iter_mut().find(|c| c.id == id)
    }

    pub fn index_of(&self, id: &str) -> Option<usize> {
        self.nb.cells.iter().position(|c| c.id == id)
    }
}

pub struct Workspace {
    pub project: Option<Project>,
    /// The databases attached to the project, in the order they were added.
    pub connections: Vec<Connection>,
    pub notebooks: Vec<OpenNotebook>,
    pub active: usize,
    pub cancel: Arc<AtomicBool>,
    pub running: bool,
    seq: u64,
}

impl Default for Workspace {
    /// There is always one notebook to show. A project that fails to open leaves this one
    /// behind, rather than a workspace with no notebook at all, which the frontend cannot read.
    fn default() -> Self {
        Workspace {
            project: None,
            connections: Vec::new(),
            notebooks: vec![OpenNotebook::new(None, "Untitled".to_string(), Notebook::default())],
            active: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            running: false,
            seq: 0,
        }
    }
}

impl Workspace {
    /// The active notebook. Callers keep at least one notebook open.
    pub fn notebook(&mut self) -> &mut OpenNotebook {
        &mut self.notebooks[self.active]
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

pub struct AppState {
    pub engine: Arc<Engine>,
    pub ws: Mutex<Workspace>,
    /// Counts the runs that have finished, so that a waiter can tell whether
    /// the run it asked for is the one that just ended.
    pub run_seq: AtomicU64,
    /// Woken when a run finishes.
    pub run_done: Arc<tokio::sync::Notify>,
    pub sidecar: OnceLock<Arc<Sidecar>>,
    /// The assistant, which runs in its own process.
    pub agent: OnceLock<Arc<crate::agent::AgentSidecar>>,
    pub python: Mutex<PythonInfo>,
    /// Sends a snapshot to the frontend.
    pub notify: Box<dyn Fn(NotebookView) + Send + Sync>,
    /// `host:port` of the loopback socket the kernel reaches the engine through.
    pub data_addr: String,
    /// True while the Python environment is being created.
    pub setting_up: AtomicBool,
}

impl AppState {
    pub fn sidecar(&self) -> Option<Arc<Sidecar>> {
        self.sidecar.get().cloned()
    }

    /// A snapshot of the active notebook for the frontend.
    pub fn view(&self) -> NotebookView {
        let mut ws = self.ws.lock().unwrap();
        ws.seq += 1;
        let tabs = ws
            .notebooks
            .iter()
            .map(|n| NotebookTab {
                path: n.path.as_ref().map(|p| p.to_string_lossy().to_string()),
                name: n.name.clone(),
                dirty: n.dirty,
            })
            .collect();
        let nb = &ws.notebooks[ws.active];
        NotebookView {
            path: nb.path.as_ref().map(|p| p.to_string_lossy().to_string()),
            name: nb.name.clone(),
            dirty: nb.dirty,
            seq: ws.seq,
            cells: nb.nb.cells.iter().map(CellView::from).collect(),
            edges: nb.graph.edges.clone(),
            stale: nb.nb.cells.iter().filter(|c| c.state == CellState::Stale).count(),
            running: ws.running,
            tabs,
            active: ws.active,
            undo: history_label(nb, nb.history.undo_entry()),
            redo: history_label(nb, nb.history.redo_entry()),
        }
    }

    /// Pushes a fresh snapshot to the frontend.
    pub fn emit(&self) {
        (self.notify)(self.view());
    }
}

/// What the undo or redo button says for the step on top of a stack.
fn history_label(nb: &OpenNotebook, entry: Option<&Entry>) -> Option<HistoryLabel> {
    let entry = entry?;
    let label = match entry.change {
        Change::Source => match entry.cell.as_deref().and_then(|id| nb.index_of(id)) {
            Some(i) => format!("typing in cell {}", i + 1),
            None => "typing".to_string(),
        },
        other => other.label(entry.count),
    };
    Some(HistoryLabel { label, text: entry.change.is_text() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> AppState {
        AppState {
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
        }
    }

    /// A project that fails to open leaves the workspace as it was. There is still a notebook
    /// to show, so the frontend gets a view rather than a panic.
    #[test]
    fn a_workspace_with_no_project_still_has_a_view() {
        let state = state();
        let view = state.view();
        assert_eq!(view.tabs.len(), 1);
        assert_eq!(view.tabs[0].name, "Untitled");
    }

    /// A Python cell that breaks a rule shows the problem the kernel found, before it is run.
    #[test]
    fn a_python_cell_shows_the_problem_the_kernel_found() {
        let state = state();
        let mut ws = state.ws.lock().unwrap();
        let nb = ws.notebook();
        let mut cell = Cell::new("c1".to_string(), CellKind::Python, String::new(), "df['x'] = 1".to_string());
        cell.analysis.errors = vec!["cannot change 'df' here: it is defined in another cell.".to_string()];
        nb.nb.cells.push(cell);
        nb.refresh();
        assert_eq!(nb.nb.cells[0].problem.as_deref(), Some("cannot change 'df' here: it is defined in another cell."));
    }
}
