//! A project is a folder: its notebooks and its data files.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::engine::{quote_literal, ChartSpec, Engine};
use crate::notebook::{Cell, CellKind, Notebook};

pub type Result<T> = std::result::Result<T, String>;

const NOTEBOOK_EXT: &str = "analyzer";
const DATA_EXTS: [&str; 10] = ["csv", "tsv", "parquet", "json", "jsonl", "xlsx", "xls", "db", "duckdb", "arrow"];

#[derive(Clone, Debug, Serialize)]
pub struct Project {
    pub path: String,
    pub name: String,
    pub notebooks: Vec<String>,
    pub files: Vec<ProjectFile>,
    pub connections: Vec<Connection>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ProjectFile {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// The name the engine knows this file by, when it can read the format.
    pub view: Option<String>,
}

/// A database attached to the project. Only file databases are kept; a Postgres
/// string is asked for each time, so no password is written to disk.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Connection {
    pub name: String,
    /// `sqlite` or `duckdb`, or `postgres` for one that is not kept.
    pub kind: String,
    /// The file, relative to the project folder when it is inside it. Empty for `postgres`.
    pub path: String,
}

const CONNECTIONS_FILE: &str = "connections.json";

/// The file databases the project remembers. A missing or unreadable file means none.
pub fn load_connections(dir: &Path) -> Vec<Connection> {
    let Ok(text) = fs::read_to_string(dir.join(CONNECTIONS_FILE)) else { return Vec::new() };
    // A Postgres string is not kept, so one that an older build wrote is not read back.
    serde_json::from_str::<Vec<Connection>>(&text)
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c.kind != "postgres")
        .collect()
}

pub fn save_connections(dir: &Path, connections: &[Connection]) -> Result<()> {
    let file = dir.join(CONNECTIONS_FILE);
    // A Postgres string is used for the session only, so it is never written down.
    let kept: Vec<Connection> = connections.iter().filter(|c| c.kind != "postgres").cloned().collect();
    // A project without connections has no file.
    if kept.is_empty() {
        return match fs::remove_file(&file) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("cannot remove {CONNECTIONS_FILE}: {err}")),
        };
    }
    let text = serde_json::to_string_pretty(&kept).map_err(|e| e.to_string())?;
    fs::write(file, text).map_err(|e| format!("cannot write {CONNECTIONS_FILE}: {e}"))
}

/// The DuckDB function that reads a data file, by extension.
pub fn reader_for(file: &str) -> Option<&'static str> {
    let ext = Path::new(file).extension().and_then(|e| e.to_str())?.to_lowercase();
    match ext.as_str() {
        "csv" | "tsv" => Some("read_csv_auto"),
        "parquet" => Some("read_parquet"),
        "json" | "jsonl" => Some("read_json_auto"),
        _ => None,
    }
}

/// The name a data file is queried by: its name without the extension.
pub fn view_name(file: &str) -> Option<String> {
    let stem = Path::new(file).file_stem()?.to_str()?;
    // The catalog hides names that start with an underscore, and a dot would read as a qualifier.
    if stem.is_empty() || stem.starts_with('_') || stem.contains('.') {
        return None;
    }
    Some(stem.to_string())
}

/// How far below the project folder notebooks and data files are looked for.
const MAX_DEPTH: usize = 4;
/// Folders that never hold a project's own files.
const SKIP_DIRS: [&str; 5] = ["node_modules", "target", ".venv", "venv", "__pycache__"];

/// What a project folder holds: its notebooks and data files, in subfolders too.
pub fn scan(dir: &Path) -> Result<Project> {
    let mut notebooks = Vec::new();
    let mut files = Vec::new();
    walk(dir, dir, 0, &mut notebooks, &mut files)?;
    notebooks.sort();
    files.sort_by(|a, b| a.name.cmp(&b.name));
    // Two files with the same name in different folders would want the same view: the first one keeps it.
    let mut taken = HashSet::new();
    for file in &mut files {
        if let Some(view) = &file.view {
            if !taken.insert(view.clone()) {
                file.view = None;
            }
        }
    }
    let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| dir.to_string_lossy().to_string());
    Ok(Project { path: dir.to_string_lossy().to_string(), name, notebooks, files, connections: load_connections(dir) })
}

fn walk(root: &Path, dir: &Path, depth: usize, notebooks: &mut Vec<String>, files: &mut Vec<ProjectFile>) -> Result<()> {
    let entries = fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    let mut folders = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            if depth < MAX_DEPTH && !SKIP_DIRS.contains(&name.as_str()) {
                folders.push(path);
            }
            continue;
        }
        if !path.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()) else { continue };
        // Paths are kept relative to the project folder, with slashes, so that they read the same everywhere.
        let relative = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        if ext == NOTEBOOK_EXT {
            notebooks.push(relative);
        } else if DATA_EXTS.contains(&ext.as_str()) {
            files.push(ProjectFile {
                view: reader_for(&relative).and_then(|_| view_name(&relative)),
                name: relative,
                path: path.to_string_lossy().to_string(),
                size: entry.metadata().map(|m| m.len()).unwrap_or(0),
            });
        }
    }
    for folder in folders {
        walk(root, &folder, depth + 1, notebooks, files)?;
    }
    Ok(())
}

pub fn load_notebook(path: &Path) -> Result<Notebook> {
    let text = fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{} is not a valid notebook: {e}", path.display()))
}

pub fn save_notebook(path: &Path, nb: &Notebook) -> Result<()> {
    let text = serde_json::to_string_pretty(nb).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

const SAMPLE_VERSION: &str = "2";

/// Writes a small sample project so the app has something to show on first launch.
pub fn create_sample(dir: &Path, engine: &Engine) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let stamp = dir.join(".sample-version");
    if fs::read_to_string(&stamp).unwrap_or_default().trim() != SAMPLE_VERSION {
        // A sample from an older version: start it over.
        let _ = fs::remove_file(dir.join("sales.parquet"));
        let _ = fs::remove_file(dir.join("01-sales-analysis.analyzer"));
        fs::write(&stamp, SAMPLE_VERSION).map_err(|e| format!("cannot write {}: {e}", stamp.display()))?;
    }
    let sales = dir.join("sales.parquet");
    if !sales.exists() {
        let sql = format!(
            "COPY (
                WITH raw AS (
                    SELECT i, hash(i) AS h1, hash(i * 7) AS h2, hash(i * 13) AS h3, hash(i * 17) AS h5
                    FROM range(60000) t(i)
                )
                SELECT
                    100000 + i AS order_id,
                    DATE '2025-01-01' + CAST(i * 0.012 AS INTEGER) AS order_date,
                    CASE
                        WHEN h1 % 100 < 31 THEN 'North'
                        WHEN h1 % 100 < 54 THEN 'West'
                        WHEN h1 % 100 < 72 THEN 'East'
                        WHEN h1 % 100 < 87 THEN 'South'
                        WHEN h1 % 100 < 96 THEN 'Central'
                        ELSE 'Other'
                    END AS region,
                    (ARRAY['Widget A', 'Widget B', 'Widget C', 'Widget D'])[1 + CAST(h2 % 4 AS INTEGER)] AS product,
                    round((20 + CAST(h3 % 900 AS DOUBLE)) * (CASE WHEN h1 % 100 < 31 THEN 1.3 WHEN h1 % 100 < 54 THEN 1.1 ELSE 0.9 END), 2) AS amount,
                    5000 + CAST(h5 % 4000 AS INTEGER) AS customer_id
                FROM raw
            ) TO {} (FORMAT PARQUET)",
            quote_literal(&sales.to_string_lossy())
        );
        engine.execute(&sql)?;
    }
    let notebook = dir.join("01-sales-analysis.analyzer");
    if !notebook.exists() {
        save_notebook(&notebook, &sample_notebook())?;
    }
    Ok(())
}

fn sample_notebook() -> Notebook {
    let sql = |id: &str, name: &str, source: &str| Cell::new(id.to_string(), CellKind::Sql, name.to_string(), source.to_string());
    let mut top = sql(
        "c4",
        "top",
        "import polars as pl\n\ntop = sql(\"SELECT * FROM top_regions\")\ntop.head(10)",
    );
    top.kind = CellKind::Python;
    let mut notes = sql("c5", "", "## Findings\n\nNorth leads revenue. Replace this with what you find.");
    notes.kind = CellKind::Markdown;
    let mut chart = sql("c6", "", "");
    chart.kind = CellKind::Chart;
    chart.chart = Some(ChartSpec {
        source: "top_regions".to_string(),
        mark: "bar".to_string(),
        x: "region".to_string(),
        y: Some("revenue".to_string()),
        color: None,
        aggregate: "none".to_string(),
        time_unit: None,
        title: None,
        sort: "none".to_string(),
        horizontal: false,
        stacked: true,
    });
    Notebook {
        version: 1,
        cells: vec![
            sql("c1", "sales_2026", "SELECT * FROM read_parquet('sales.parquet')\nWHERE order_date >= DATE '2026-01-01'"),
            sql(
                "c2",
                "top_regions",
                "SELECT region, round(sum(amount)) AS revenue, count(*) AS orders\nFROM sales_2026\nGROUP BY 1\nORDER BY 2 DESC",
            ),
            sql(
                "c3",
                "monthly",
                "SELECT date_trunc('month', order_date) AS month, round(sum(amount)) AS revenue\nFROM sales_2026\nGROUP BY 1\nORDER BY 1",
            ),
            top,
            notes,
            chart,
        ],
    }
}
