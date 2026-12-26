//! The notebook document and the reactive graph over its cells.

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

use crate::engine::{ChartSpec, ColumnInfo};
use crate::sql::{self, Analysis};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CellKind {
    Sql,
    Python,
    Markdown,
    Chart,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CellState {
    #[default]
    Never,
    Stale,
    Queued,
    Running,
    Ok,
    Error,
    Blocked,
}

/// What a cell produced. Tables are references to the engine's catalog.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Output {
    Table { name: String, rows: u64, columns: Vec<ColumnInfo> },
    Text { text: String },
    Html { html: String },
    Image { mime: String, data: String },
    Svg { svg: String },
    VegaLite { spec: serde_json::Value },
    Plotly { spec: serde_json::Value },
    Error { ename: String, evalue: String, traceback: Vec<String> },
}

/// One cell. Only the first four fields are saved to disk; the rest is run state.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Cell {
    pub id: String,
    pub kind: CellKind,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub chart: Option<ChartSpec>,
    #[serde(skip)]
    pub state: CellState,
    #[serde(skip)]
    pub reason: Option<String>,
    /// A static problem found by analysis, shown before the cell is run.
    #[serde(skip)]
    pub problem: Option<String>,
    #[serde(skip)]
    pub error: Option<String>,
    #[serde(skip)]
    pub outputs: Vec<Output>,
    /// Goes up whenever `outputs` is replaced, so the frontend knows which outputs it has not seen.
    #[serde(skip)]
    pub outputs_rev: u64,
    #[serde(skip)]
    pub duration_ms: Option<u64>,
    #[serde(skip)]
    pub analysis: Analysis,
    /// Names this cell defined before its last edit, so leftovers can be dropped from the catalog.
    #[serde(skip)]
    pub prev_defs: Vec<String>,
}

impl Cell {
    pub fn new(id: String, kind: CellKind, name: String, source: String) -> Self {
        Cell {
            id,
            kind,
            name,
            source,
            chart: None,
            state: CellState::Never,
            reason: None,
            problem: None,
            error: None,
            outputs: Vec::new(),
            outputs_rev: 0,
            duration_ms: None,
            analysis: Analysis::default(),
            prev_defs: Vec::new(),
        }
    }

    /// Works out what a SQL cell defines and uses from its source.
    pub fn analyze_sql(&mut self) {
        let facts = sql::analyze(&self.source);
        let mut defs = facts.analysis.defs;
        if facts.last_is_query && crate::engine::is_identifier(&self.name) {
            defs.push(sql::Def { name: self.name.clone(), import: None });
        }
        self.prev_defs = self.analysis.defs.iter().map(|d| d.name.clone()).collect();
        self.analysis = Analysis { defs, ..facts.analysis };
    }

    /// A chart cell uses the table it reads and defines nothing.
    pub fn analyze_chart(&mut self) {
        let uses = self.chart.as_ref().map(|c| vec![c.source.to_lowercase()]).unwrap_or_default();
        self.analysis = Analysis { uses, ..Analysis::default() };
    }
}

fn one() -> u32 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Notebook {
    #[serde(default = "one")]
    pub version: u32,
    #[serde(default)]
    pub cells: Vec<Cell>,
}

impl Default for Notebook {
    fn default() -> Self {
        Notebook { version: 1, cells: Vec::new() }
    }
}

/// A cell as the frontend sees it: the saved fields plus the run state.
#[derive(Clone, Debug, Serialize)]
pub struct CellView {
    #[serde(flatten)]
    pub cell: Cell,
    pub state: CellState,
    pub reason: Option<String>,
    pub problem: Option<String>,
    pub error: Option<String>,
    /// Which outputs the cell has; the outputs themselves are fetched by `cell_outputs`.
    pub outputs_rev: u64,
    pub duration_ms: Option<u64>,
}

/// What a cell produced, as the frontend asks for it.
#[derive(Clone, Debug, Serialize)]
pub struct CellOutputs {
    pub id: String,
    pub rev: u64,
    pub outputs: Vec<Output>,
}

impl From<&Cell> for CellView {
    fn from(c: &Cell) -> Self {
        CellView {
            cell: c.clone(),
            state: c.state,
            reason: c.reason.clone(),
            problem: c.problem.clone(),
            error: c.error.clone(),
            outputs_rev: c.outputs_rev,
            duration_ms: c.duration_ms,
        }
    }
}

/// One entry in the notebook tab strip.
#[derive(Clone, Debug, Serialize)]
pub struct NotebookTab {
    pub path: Option<String>,
    pub name: String,
    pub dirty: bool,
}

/// What the frontend renders. `seq` increases with every snapshot so stale ones can be dropped.
/// What an undo or redo step would do.
#[derive(Clone, Debug, Serialize)]
pub struct HistoryLabel {
    pub label: String,
    /// True when the step is a text edit, which an open editor can undo itself.
    pub text: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct NotebookView {
    pub path: Option<String>,
    pub name: String,
    pub dirty: bool,
    pub seq: u64,
    pub cells: Vec<CellView>,
    pub edges: Vec<(String, String)>,
    pub stale: usize,
    pub running: bool,
    /// Every open notebook, and the index of the active one.
    pub tabs: Vec<NotebookTab>,
    pub active: usize,
    /// The step on top of each history stack, if there is one.
    pub undo: Option<HistoryLabel>,
    pub redo: Option<HistoryLabel>,
}

#[derive(Debug, Default)]
pub struct Graph {
    /// Direct edges, from the cell that defines a name to the cell that uses it.
    pub edges: Vec<(String, String)>,
    /// Cells in dependency order. Cells inside a cycle are absent.
    pub order: Vec<String>,
    /// Static problems by cell id: duplicate definitions and cycles.
    pub problems: HashMap<String, String>,
}

impl Graph {
    /// The cell and everything that depends on it, in dependency order.
    pub fn downstream(&self, id: &str) -> Vec<String> {
        let mut reach: HashSet<&str> = HashSet::new();
        let mut stack = vec![id];
        while let Some(cur) = stack.pop() {
            if reach.insert(cur) {
                for (a, b) in &self.edges {
                    if a == cur {
                        stack.push(b.as_str());
                    }
                }
            }
        }
        self.order.iter().filter(|c| reach.contains(c.as_str())).cloned().collect()
    }
}

pub fn cell_number(cells: &[Cell], id: &str) -> usize {
    cells.iter().position(|c| c.id == id).map(|i| i + 1).unwrap_or(0)
}

/// Drops whatever a cell used to define and no longer does.
pub fn stale_defs(cell: &Cell) -> Vec<String> {
    cell.prev_defs
        .iter()
        .filter(|n| !cell.analysis.defs.iter().any(|d| d.name.eq_ignore_ascii_case(n)))
        .cloned()
        .collect()
}

/// Derives the graph from what each cell defines and uses, and enforces the
/// strict rules: one definition per name, and no cycles.
pub fn build_graph(cells: &[Cell]) -> Graph {
    let index: HashMap<&str, usize> = cells.iter().enumerate().map(|(i, c)| (c.id.as_str(), i)).collect();
    // Names are matched case-insensitively, the way DuckDB matches table names.
    let mut definers: HashMap<String, Vec<usize>> = HashMap::new();
    let mut imports: HashMap<String, HashMap<String, Vec<usize>>> = HashMap::new();
    for (i, c) in cells.iter().enumerate() {
        for d in &c.analysis.defs {
            if d.name.starts_with('_') {
                continue;
            }
            let name = d.name.to_lowercase();
            match &d.import {
                Some(module) => imports.entry(name).or_default().entry(module.clone()).or_default().push(i),
                None => definers.entry(name).or_default().push(i),
            }
        }
    }

    let mut problems: HashMap<String, String> = HashMap::new();
    for (name, owners) in &definers {
        if owners.len() > 1 {
            for &o in owners {
                let others: Vec<String> = owners.iter().filter(|&&x| x != o).map(|&x| (x + 1).to_string()).collect();
                problems.entry(cells[o].id.clone()).or_insert_with(|| format!("'{name}' is also defined in cell {}", others.join(", ")));
            }
        }
    }
    for (alias, modules) in &imports {
        if modules.len() > 1 {
            let names: Vec<&str> = modules.keys().map(|k| k.as_str()).collect();
            for owners in modules.values() {
                for &o in owners {
                    problems
                        .entry(cells[o].id.clone())
                        .or_insert_with(|| format!("'{alias}' is imported from different modules: {}", names.join(", ")));
                }
            }
        }
    }
    // A name that is imported and defined as well is defined twice.
    for (alias, modules) in &imports {
        let Some(owners) = definers.get(alias) else { continue };
        let imported: Vec<usize> = modules.values().flatten().copied().collect();
        for &o in owners {
            let where_: Vec<String> = imported.iter().map(|&i| (i + 1).to_string()).collect();
            problems
                .entry(cells[o].id.clone())
                .or_insert_with(|| format!("'{alias}' is defined here, but it is imported in cell {}", where_.join(", ")));
        }
        for &o in &imported {
            let where_: Vec<String> = owners.iter().map(|&i| (i + 1).to_string()).collect();
            problems
                .entry(cells[o].id.clone())
                .or_insert_with(|| format!("'{alias}' is imported here, but it is defined in cell {}", where_.join(", ")));
        }
    }

    let mut edges = Vec::new();
    let mut seen = HashSet::new();
    for (j, c) in cells.iter().enumerate() {
        for u in &c.analysis.uses {
            let name = u.to_lowercase();
            if let Some(owners) = definers.get(&name) {
                for &i in owners {
                    if i != j && seen.insert((i, j)) {
                        edges.push((cells[i].id.clone(), cells[j].id.clone()));
                    }
                }
            }
            // A name that comes from an import depends on the cell that imported it, when
            // there is only one cell that imported it. With several, there is no one source
            // to depend on, and the cells that imported it differently are already a problem.
            if let Some(modules) = imports.get(&name) {
                let owners: Vec<usize> = modules.values().flatten().copied().collect();
                if owners.len() == 1 {
                    let i = owners[0];
                    if i != j && seen.insert((i, j)) {
                        edges.push((cells[i].id.clone(), cells[j].id.clone()));
                    }
                }
            }
        }
    }

    // Kahn's algorithm; whatever is left over sits in a cycle.
    let n = cells.len();
    let mut indegree = vec![0usize; n];
    for (_, b) in &edges {
        indegree[index[b.as_str()]] += 1;
    }
    let mut queue: VecDeque<usize> = (0..n).filter(|&i| indegree[i] == 0).collect();
    let mut order = Vec::new();
    while let Some(i) = queue.pop_front() {
        order.push(cells[i].id.clone());
        for (a, b) in &edges {
            if *a == cells[i].id {
                let j = index[b.as_str()];
                indegree[j] -= 1;
                if indegree[j] == 0 {
                    queue.push_back(j);
                }
            }
        }
    }
    if order.len() < n {
        let placed: HashSet<&String> = order.iter().collect();
        let stuck: Vec<usize> = (0..n).filter(|&i| !placed.contains(&cells[i].id)).collect();
        let names: Vec<String> = stuck.iter().map(|&i| (i + 1).to_string()).collect();
        for &i in &stuck {
            problems.entry(cells[i].id.clone()).or_insert_with(|| format!("dependency cycle through cells {}", names.join(", ")));
        }
        // The cells in the cycle still run, in the order they are written, so that they can be
        // marked stale like any other cell.
        order.extend(stuck.iter().map(|&i| cells[i].id.clone()));
    }

    Graph { edges, order, problems }
}

/// Marks the cell and everything downstream as stale, unless it has never run.
pub fn mark_stale(cells: &mut [Cell], graph: &Graph, id: &str, reason: &str) {
    let n = cell_number(cells, id);
    for cid in graph.downstream(id) {
        let Some(c) = cells.iter_mut().find(|c| c.id == cid) else { continue };
        if c.kind == CellKind::Markdown || c.state == CellState::Never || c.state == CellState::Running {
            continue;
        }
        c.state = CellState::Stale;
        c.reason = Some(if cid == id { reason.to_string() } else { format!("depends on cell {n}") });
    }
}

/// A result name that no other cell uses yet, such as `q3`.
pub fn next_name(cells: &[Cell], stem: &str) -> String {
    let taken: HashSet<&str> = cells.iter().map(|c| c.name.as_str()).collect();
    (1..).map(|n| format!("{stem}{n}")).find(|name| !taken.contains(name.as_str())).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql::Def;

    fn cell(id: &str, defs: &[&str], uses: &[&str]) -> Cell {
        let mut c = Cell::new(id.to_string(), CellKind::Sql, String::new(), String::new());
        c.analysis = Analysis {
            defs: defs.iter().map(|d| Def { name: d.to_string(), import: None }).collect(),
            uses: uses.iter().map(|u| u.to_string()).collect(),
            sql: Vec::new(),
            error: None,
            errors: Vec::new(),
        };
        c
    }

    #[test]
    fn orders_cells_by_dependency() {
        let cells = vec![cell("c", &["top"], &["sales"]), cell("a", &["sales"], &[]), cell("b", &[], &["sales", "top"])];
        let g = build_graph(&cells);
        assert_eq!(g.order, vec!["a", "c", "b"]);
        assert_eq!(g.downstream("a"), vec!["a", "c", "b"]);
        assert_eq!(g.downstream("c"), vec!["c", "b"]);
        assert!(g.problems.is_empty());
    }

    #[test]
    fn flags_duplicate_definitions() {
        let cells = vec![cell("a", &["df"], &[]), cell("b", &["df"], &[])];
        let g = build_graph(&cells);
        assert_eq!(g.problems.len(), 2);
        assert!(g.problems["a"].contains("cell 2"));
    }

    #[test]
    fn flags_cycles() {
        let cells = vec![cell("a", &["x"], &["y"]), cell("b", &["y"], &["x"])];
        let g = build_graph(&cells);
        assert!(g.problems["a"].contains("cycle"));
    }

    /// A cell in a cycle still runs, and is still marked stale when what it needs changes.
    #[test]
    fn a_cycle_is_still_run_and_marked_stale() {
        let cells = vec![cell("a", &["x"], &["y"]), cell("b", &["y"], &["x"])];
        let g = build_graph(&cells);
        assert_eq!(g.order.len(), 2);
        assert_eq!(g.downstream("a").len(), 2);
    }

    /// A name that comes from an import depends on the cell that imported it.
    #[test]
    fn a_name_that_is_imported_depends_on_the_cell_that_imported_it() {
        let mut a = cell("a", &[], &[]);
        a.analysis.defs = vec![Def { name: "pd".to_string(), import: Some("pandas".to_string()) }];
        let cells = vec![a, cell("b", &[], &["pd"])];
        let g = build_graph(&cells);
        assert!(g.edges.contains(&("a".to_string(), "b".to_string())));
        assert_eq!(g.downstream("a"), vec!["a".to_string(), "b".to_string()]);
    }

    /// A name that is imported in one cell and defined in another is defined twice.
    #[test]
    fn a_name_that_is_both_imported_and_defined_is_a_problem() {
        let mut a = cell("a", &[], &[]);
        a.analysis.defs = vec![Def { name: "pd".to_string(), import: Some("pandas".to_string()) }];
        let cells = vec![a, cell("b", &["pd"], &[])];
        let g = build_graph(&cells);
        assert!(g.problems["a"].contains("pd"));
        assert!(g.problems["b"].contains("pd"));
    }

    #[test]
    fn private_names_are_not_shared() {
        let cells = vec![cell("a", &["_tmp"], &[]), cell("b", &[], &["_tmp"])];
        let g = build_graph(&cells);
        assert!(g.edges.is_empty());
    }
}
