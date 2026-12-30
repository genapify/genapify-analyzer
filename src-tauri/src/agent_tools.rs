//! The tools the assistant can use.
//!
//! The catalog lives here rather than in the sidecar, because the sidecar
//! holds no tools of its own: the model can only ask for what is listed
//! below, and every one of them runs in the backend, under the backend's
//! rules.
//!
//! Nothing here happens without the user's permission. The permission mode
//! says how much the user has to be asked about; by default they are asked
//! about every operation, reading as well as writing.
//!
//! The notebook and the assistant are peers. Reads of the engine wait only a
//! moment for it and are stopped on their own if they run long, so the
//! assistant can neither hold up the notebook nor be held up by it.

use std::io::Read;
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::Duration;

use duckdb::arrow::datatypes::SchemaRef;
use duckdb::arrow::record_batch::RecordBatch;
use duckdb::arrow::util::display::{ArrayFormatter, FormatOptions};
use duckdb::Connection;
use serde_json::{json, Value};
use sqlparser::ast::{Expr, ObjectName, Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::DuckDbDialect;
use sqlparser::parser::Parser;

use crate::engine::{self, AssistantRead, AssistantSlot, ChartSpec};
use crate::notebook::{CellKind, CellState};
use crate::session::AppState;

/// How long a read waits for the engine before saying the notebook is busy.
const READ_WAIT: Duration = Duration::from_secs(2);
/// How long a read may run before it is stopped.
const READ_LIMIT: Duration = Duration::from_secs(15);
/// The most rows a query the assistant asked for may return.
const QUERY_ROW_LIMIT: usize = 200;

pub struct ToolSpec {
    pub name: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// The schema as JSON, so that it can live in a constant.
    pub parameters: &'static str,
    /// Whether this changes the notebook, the files or what the app has open.
    pub writes: bool,
}

const LIST_CONTEXT: ToolSpec = ToolSpec {
    name: "list_context",
    label: "List context",
    description: "The notebook's cells, the tables in the catalog, and the files in the project.",
    parameters: r#"{ "type": "object", "properties": {} }"#,
    writes: false,
};

const DESCRIBE_TABLE: ToolSpec = ToolSpec {
    name: "describe_table",
    label: "Describe table",
    description: "The columns of a table, their types, and how many rows it has.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "name": { "type": "string", "description": "The table's name, as it appears in the catalog." }
        },
        "required": ["name"]
    }"#,
    writes: false,
};

const PROFILE_TABLE: ToolSpec = ToolSpec {
    name: "profile_table",
    label: "Profile table",
    description: "What is known about each column: how many distinct values, how many missing, the range, and the commonest values.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "name": { "type": "string", "description": "The table's name, as it appears in the catalog." }
        },
        "required": ["name"]
    }"#,
    writes: false,
};

const PREVIEW_TABLE: ToolSpec = ToolSpec {
    name: "preview_table",
    label: "Preview table",
    description: "The first rows of a table, as a table.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "name": { "type": "string", "description": "The table's name, as it appears in the catalog." },
            "limit": { "type": "integer", "description": "How many rows to show. At most 50." }
        },
        "required": ["name"]
    }"#,
    writes: false,
};

const QUERY: ToolSpec = ToolSpec {
    name: "query",
    label: "Run a query",
    description: "Run one read-only SQL statement and get the rows back. Only SELECT and WITH are allowed, the result is capped, and it may only read tables in the catalog: no function that reads a file or the network.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "sql": { "type": "string", "description": "The statement to run." },
            "limit": { "type": "integer", "description": "How many rows to bring back. At most 200." }
        },
        "required": ["sql"]
    }"#,
    writes: false,
};

const READ_CELL: ToolSpec = ToolSpec {
    name: "read_cell",
    label: "Read cell",
    description: "A cell's source, its kind, and what it produced.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The cell's id, as the notebook context shows it." }
        },
        "required": ["id"]
    }"#,
    writes: false,
};

const LIST_FILES: ToolSpec = ToolSpec {
    name: "list_files",
    label: "List files",
    description: "The files in the project folder.",
    parameters: r#"{ "type": "object", "properties": {} }"#,
    writes: false,
};

const READ_FILE: ToolSpec = ToolSpec {
    name: "read_file",
    label: "Read file",
    description: "The contents of a text file in the project folder.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The file's path, relative to the project folder." },
            "maxBytes": { "type": "integer", "description": "How much of it to read. At most 200,000 bytes." }
        },
        "required": ["path"]
    }"#,
    writes: false,
};

const LIST_NOTEBOOKS: ToolSpec = ToolSpec {
    name: "list_notebooks",
    label: "List notebooks",
    description: "The notebooks in the project, which one is open, and which one the user is looking at.",
    parameters: r#"{ "type": "object", "properties": {} }"#,
    writes: false,
};

const ASK_USER: ToolSpec = ToolSpec {
    name: "ask_user",
    label: "Ask the user",
    description: "Ask the user a question and wait for the answer. Use it when the answer decides what to do next and the notebook cannot tell you.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "question": { "type": "string", "description": "The question, in one sentence." },
            "options": {
                "type": "array",
                "description": "Answers the user can pick from. Leave it out to let them type.",
                "items": { "type": "string" }
            }
        },
        "required": ["question"]
    }"#,
    writes: false,
};

const ADD_CELL: ToolSpec = ToolSpec {
    name: "add_cell",
    label: "Add cell",
    description: "Add a cell to the notebook. The user sees it before it is added.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "kind": { "type": "string", "description": "sql, python, markdown or chart." },
            "source": { "type": "string", "description": "The cell's text." },
            "after": { "type": "string", "description": "The id of the cell to put it after, as the notebook context shows it. Put it last when this is left out." }
        },
        "required": ["kind"]
    }"#,
    writes: true,
};

const UPDATE_CELL: ToolSpec = ToolSpec {
    name: "update_cell",
    label: "Update cell",
    description: "Replace the text of a cell. The user sees the change before it is made.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The cell's id, as the notebook context shows it." },
            "source": { "type": "string", "description": "The cell's new text." }
        },
        "required": ["id", "source"]
    }"#,
    writes: true,
};

const DELETE_CELL: ToolSpec = ToolSpec {
    name: "delete_cell",
    label: "Delete cell",
    description: "Remove a cell from the notebook. The user sees which one before it goes.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The cell's id, as the notebook context shows it." }
        },
        "required": ["id"]
    }"#,
    writes: true,
};

const RENAME_CELL: ToolSpec = ToolSpec {
    name: "rename_cell",
    label: "Rename result",
    description: "Rename the result of a SQL cell, so it can be used by another cell.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The cell's id, as the notebook context shows it." },
            "name": { "type": "string", "description": "The new name. A letter or underscore, then letters, digits or underscores." }
        },
        "required": ["id", "name"]
    }"#,
    writes: true,
};

const SET_CHART: ToolSpec = ToolSpec {
    name: "set_chart",
    label: "Set chart",
    description: "Put a chart on a chart cell: the table it reads, the mark, the axes, the aggregation and the colour.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The chart cell's id, as the notebook context shows it." },
            "spec": {
                "type": "object",
                "description": "The chart.",
                "properties": {
                    "source": { "type": "string", "description": "The table the chart reads." },
                    "mark": { "type": "string", "description": "bar, line, point or area." },
                    "x": { "type": "string", "description": "The column on the x axis." },
                    "y": { "type": "string", "description": "The column on the y axis. Leave it out to count rows." },
                    "color": { "type": "string", "description": "The column that gives each series its colour." },
                    "aggregate": { "type": "string", "description": "none, sum, avg, count, median, min or max." },
                    "time_unit": { "type": "string", "description": "day, week, month, quarter or year, for a time column." },
                    "title": { "type": "string", "description": "The chart's title." },
                    "sort": { "type": "string", "description": "none, value_desc, value_asc or label." },
                    "horizontal": { "type": "boolean", "description": "Whether the bars lie down." },
                    "stacked": { "type": "boolean", "description": "Whether the series are stacked." }
                },
                "required": ["source", "mark", "x", "aggregate"]
            }
        },
        "required": ["id", "spec"]
    }"#,
    writes: true,
};

const ADD_CHART: ToolSpec = ToolSpec {
    name: "add_chart",
    label: "Add chart",
    description: "Add a chart to the notebook. The chart reads a table, so the table has to exist and the columns have to be that table's own. Look at the table first with describe_table.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "source": { "type": "string", "description": "The table the chart reads." },
            "mark": { "type": "string", "description": "bar, line, point or area." },
            "x": { "type": "string", "description": "The column on the x axis." },
            "y": { "type": "string", "description": "The column on the y axis. Not needed when the aggregate is count." },
            "color": { "type": "string", "description": "The column that gives each series its colour." },
            "aggregate": { "type": "string", "description": "none, sum, avg, count, median, min or max." },
            "time_unit": { "type": "string", "description": "day, week, month, quarter or year, for a time column." },
            "title": { "type": "string", "description": "The chart's title." },
            "sort": { "type": "string", "description": "none, value_desc, value_asc or label." },
            "horizontal": { "type": "boolean", "description": "Whether the bars lie down." },
            "stacked": { "type": "boolean", "description": "Whether the series are stacked." },
            "after": { "type": "string", "description": "The id of the cell to put it after, as the notebook context shows it. Put it last when this is left out." }
        },
        "required": ["source", "mark", "x"]
    }"#,
    writes: true,
};

const RUN_CELLS: ToolSpec = ToolSpec {
    name: "run_cells",
    label: "Run cells",
    description: "Run cells and everything that depends on them, and wait for the run to finish.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "ids": { "type": "array", "description": "The ids of the cells to run, as the notebook context shows them.", "items": { "type": "string" } }
        },
        "required": ["ids"]
    }"#,
    writes: true,
};

const WRITE_FILE: ToolSpec = ToolSpec {
    name: "write_file",
    label: "Write file",
    description: "Write a text file into the project folder, for example to export a result as CSV.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The file's path, relative to the project folder." },
            "contents": { "type": "string", "description": "What to write." }
        },
        "required": ["path", "contents"]
    }"#,
    writes: true,
};

const OPEN_NOTEBOOK: ToolSpec = ToolSpec {
    name: "open_notebook",
    label: "Open notebook",
    description: "Open another notebook in the project, or bring it forward when it is already open. The user sees it before it opens.",
    parameters: r#"{
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The notebook's path, relative to the project folder." }
        },
        "required": ["path"]
    }"#,
    writes: true,
};

const ALL: [ToolSpec; 19] = [
    LIST_CONTEXT,
    DESCRIBE_TABLE,
    PROFILE_TABLE,
    PREVIEW_TABLE,
    QUERY,
    READ_CELL,
    LIST_FILES,
    READ_FILE,
    LIST_NOTEBOOKS,
    ASK_USER,
    ADD_CELL,
    UPDATE_CELL,
    DELETE_CELL,
    RENAME_CELL,
    SET_CHART,
    ADD_CHART,
    RUN_CELLS,
    WRITE_FILE,
    OPEN_NOTEBOOK,
];

pub fn all() -> &'static [ToolSpec] {
    &ALL
}

/// The catalog, in the shape the sidecar takes it.
pub fn catalog() -> Vec<Value> {
    catalog_without(&[])
}

/// The catalog without the tools that are turned off for this project.
pub fn catalog_without(disabled: &[String]) -> Vec<Value> {
    all()
        .iter()
        .filter(|spec| !disabled.iter().any(|name| name == spec.name))
        .map(|spec| {
            json!({
                "name": spec.name,
                "label": spec.label,
                "description": spec.description,
                "writes": spec.writes,
                "parameters": serde_json::from_str(spec.parameters).unwrap_or_else(|_| json!({ "type": "object" })),
            })
        })
        .collect()
}

/// The tools, as the settings list them.
pub fn describe() -> Vec<Value> {
    all()
        .iter()
        .map(|spec| {
            json!({
                "name": spec.name,
                "label": spec.label,
                "description": spec.description,
                "writes": spec.writes,
            })
        })
        .collect()
}

pub fn find(name: &str) -> Option<&'static ToolSpec> {
    all().iter().find(|spec| spec.name == name)
}

/// Whether the user has to be asked before this tool runs.
pub fn needs_approval(spec: &ToolSpec, permission: &str) -> bool {
    // A query reads whatever the engine can reach, so the user sees it in every mode.
    if spec.name == QUERY.name {
        return true;
    }
    match permission {
        "allow" => false,
        "ask-writes" => spec.writes,
        // The user asked for every operation to be permitted, so this is the default.
        _ => true,
    }
}

/// What the tool is about to do, in words the user can read before saying yes.
pub fn preview(state: &AppState, name: &str, arguments: &Value) -> String {
    let view = state.view();
    let number_of = |id: &str| {
        view.cells
            .iter()
            .position(|c| c.cell.id == id)
            .map(|index| index + 1)
            .unwrap_or(0)
    };
    match name {
        "add_cell" => {
            let kind = arguments.get("kind").and_then(|v| v.as_str()).unwrap_or("sql");
            let source = arguments.get("source").and_then(|v| v.as_str()).unwrap_or("");
            format!("Add a {kind} cell:\n\n{source}")
        }
        "update_cell" => {
            let id = arguments.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let source = arguments.get("source").and_then(|v| v.as_str()).unwrap_or("");
            let before = view
                .cells
                .iter()
                .find(|c| c.cell.id == id)
                .map(|c| c.cell.source.clone())
                .unwrap_or_default();
            format!("Replace cell {}:\n\nbefore:\n{before}\n\nafter:\n{source}", number_of(id))
        }
        "delete_cell" => {
            let id = arguments.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let cell = view.cells.iter().find(|c| c.cell.id == id);
            match cell {
                Some(cell) => format!("Delete cell {}:\n\n{}", number_of(id), cell.cell.source),
                None => "Delete a cell that is not there.".to_string(),
            }
        }
        "rename_cell" => {
            let id = arguments.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = arguments.get("name").and_then(|v| v.as_str()).unwrap_or("");
            format!("Rename cell {} to {name}.", number_of(id))
        }
        "set_chart" => {
            let id = arguments.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let spec = arguments.get("spec").cloned().unwrap_or(json!({}));
            format!(
                "Put a chart on cell {}:\n\n{}",
                number_of(id),
                serde_json::to_string_pretty(&spec).unwrap_or_default()
            )
        }
        "add_chart" => {
            let spec = chart_spec(arguments).ok();
            match spec {
                Some(spec) => format!(
                    "Add a {} chart of {} by {}{}.",
                    spec.mark,
                    spec.source,
                    spec.x,
                    spec.y.map(|y| format!(" and {y}")).unwrap_or_default()
                ),
                None => "Add a chart.".to_string(),
            }
        }
        "run_cells" => {
            let ids: Vec<String> = arguments
                .get("ids")
                .and_then(|v| v.as_array())
                .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let names: Vec<String> = ids.iter().map(|id| format!("cell {}", number_of(id))).collect();
            format!("Run {}.", names.join(", "))
        }
        "write_file" => {
            let path = arguments.get("path").and_then(|v| v.as_str()).unwrap_or("");
            format!("Write the file {path}.")
        }
        "open_notebook" => {
            let path = arguments.get("path").and_then(|v| v.as_str()).unwrap_or("");
            format!("Open the notebook {path}.")
        }
        "query" => {
            let sql = arguments.get("sql").and_then(|v| v.as_str()).unwrap_or("");
            format!("Run this query:\n\n{sql}")
        }
        _ => format!("Run {name}."),
    }
}

/// What has to be true of the arguments before the user is asked about them.
pub fn check(state: &AppState, name: &str, arguments: &Value) -> Result<(), String> {
    let ids: Vec<String> = match name {
        "delete_cell" => arguments.get("id").and_then(|v| v.as_str()).map(|id| vec![id.to_string()]).unwrap_or_default(),
        "run_cells" => arguments
            .get("ids")
            .and_then(|v| v.as_array())
            .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        _ => return Ok(()),
    };
    if name == "run_cells" && ids.is_empty() {
        return Err("which cells should run?".to_string());
    }
    let view = state.view();
    let unknown: Vec<&String> = ids.iter().filter(|id| !view.cells.iter().any(|c| &c.cell.id == *id)).collect();
    if unknown.is_empty() {
        return Ok(());
    }
    let list: Vec<&str> = unknown.iter().map(|id| id.as_str()).collect();
    Err(format!(
        "there is no cell with the id {}; the notebook context shows the id of every cell",
        list.join(", ")
    ))
}

/// Runs a tool and returns what the model should read.
pub async fn run(state: &Arc<AppState>, name: &str, arguments: &Value) -> Result<(String, Value), String> {
    match name {
        "list_context" => list_context(state),
        "describe_table" => describe_table(state, arguments),
        "profile_table" => profile_table(state, arguments),
        "preview_table" => preview_table(state, arguments),
        "query" => query(state, arguments),
        "read_cell" => read_cell(state, arguments),
        "list_files" => list_files(state),
        "read_file" => read_file(state, arguments),
        "list_notebooks" => list_notebooks(state),
        // The user answers this one themselves; the supervisor handles it.
        "ask_user" => Err("that question is for the user to answer".to_string()),
        "add_cell" => add_cell(state, arguments).await,
        "update_cell" => update_cell(state, arguments).await,
        "delete_cell" => delete_cell(state, arguments),
        "rename_cell" => rename_cell(state, arguments),
        "set_chart" => set_chart(state, arguments),
        "add_chart" => add_chart(state, arguments),
        "run_cells" => run_cells(state, arguments).await,
        "write_file" => write_file(state, arguments),
        "open_notebook" => open_notebook(state, arguments),
        other => Err(format!("there is no tool called {other}")),
    }
}

// ---- Reading ----

/// The state of the app, as the assistant sees it at the start of a turn.
///
/// This is the short version: enough to know what the user is working on,
/// and to ask for more with `list_context` when it needs it.
pub fn context_block(state: &AppState, attachments: &[crate::agent::AgentAttachment]) -> String {
    let view = state.view();
    let mut out = format!("Notebook: {}", view.name);
    if !attachments.is_empty() {
        let names: Vec<&str> = attachments.iter().map(|a| a.label.as_str()).collect();
        out.push_str(&format!("\nThe user is asking about: {}", names.join(", ")));
    }
    if !view.cells.is_empty() {
        out.push_str("\nCells:");
        for (index, cell) in view.cells.iter().enumerate() {
            let state = if cell.state == CellState::Never { String::new() } else { format!(" ({:?})", cell.state) };
            // The id is what the tools take, so it is shown here with the number the user sees.
            out.push_str(&format!(
                "\n  {}. {} {}{} — id {}",
                index + 1,
                kind_label(cell.cell.kind),
                cell.cell.name.as_str(),
                state,
                cell.cell.id,
            ));
        }
    }
    match engine_read(state, |conn| engine::catalog_on(conn)) {
        Ok(catalog) if !catalog.is_empty() => {
            out.push_str("\nTables: ");
            let names: Vec<&str> = catalog.iter().map(|item| item.name.as_str()).collect();
            out.push_str(&names.join(", "));
        }
        Ok(_) => {}
        Err(_) => out.push_str("\nTables: the notebook is busy, so they cannot be listed right now"),
    }
    out
}

/// What the assistant can see right now.
fn list_context(state: &AppState) -> Result<(String, Value), String> {
    let view = state.view();
    let mut out = String::new();

    out.push_str(&format!("Notebook: {}\n", view.name));
    if view.cells.is_empty() {
        out.push_str("It has no cells yet.\n");
    } else {
        out.push_str("Cells:\n");
        for (index, cell) in view.cells.iter().enumerate() {
            let state = if cell.state == CellState::Never { String::new() } else { format!(" ({:?})", cell.state) };
            out.push_str(&format!(
                "  {}. {} {}{} — id {}\n      {}\n",
                index + 1,
                kind_label(cell.cell.kind),
                cell.cell.name.as_str(),
                state,
                cell.cell.id,
                first_line(&cell.cell.source),
            ));
        }
    }

    let catalog = engine_read(state, |conn| engine::catalog_on(conn))?;
    if catalog.is_empty() {
        out.push_str("\nThe catalog is empty.\n");
    } else {
        out.push_str("\nTables:\n");
        for item in &catalog {
            let rows = item.rows.map(|n| format!("{n} rows")).unwrap_or_default();
            out.push_str(&format!("  {} ({}) {rows}\n", item.name, item.kind));
        }
    }

    let project = state.ws.lock().unwrap().project.clone();
    if let Some(project) = project {
        if !project.files.is_empty() {
            out.push_str("\nFiles:\n");
            for file in &project.files {
                out.push_str(&format!("  {}\n", file.path));
            }
        }
    }

    let details = json!({
        "notebook": view.name,
        "cells": view.cells.len(),
        "tables": catalog.len(),
    });
    Ok((out, details))
}

/// The shape of a table.
fn describe_table(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let name = table_name(arguments)?;
    let (rows, columns) = engine_read(state, move |conn| {
        let table = engine::sql_on(conn, &name);
        let rows = engine::scalar_u64_on(conn, &format!("SELECT count(*) FROM {table}"))?;
        let (schema, _) = engine::query_on(conn, &format!("SELECT * FROM {table} LIMIT 0"), &[])?;
        let columns: Vec<(String, String)> = schema
            .fields()
            .iter()
            .map(|field| (field.name().clone(), field.data_type().to_string()))
            .collect();
        Ok((rows, columns))
    })?;
    let mut out = format!("{rows} rows\n");
    for (name, data_type) in &columns {
        out.push_str(&format!("  {name}: {data_type}\n"));
    }
    let details = json!({ "rows": rows, "columns": columns.len() });
    Ok((out, details))
}

/// What is known about each column.
fn profile_table(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let name = table_name(arguments)?;
    let profile = engine_read(state, move |conn| engine::profile_on(conn, &name))?;
    let mut out = String::new();
    for column in &profile {
        out.push_str(&format!(
            "  {} ({}): {} distinct, {:.0}% missing",
            column.name,
            column.data_type,
            column.distinct,
            // Already a percentage: DuckDB's summary says "33.33%", and the parser took the sign off.
            column.nulls,
        ));
        if let (Some(min), Some(max)) = (&column.min, &column.max) {
            out.push_str(&format!(", {min} to {max}"));
        }
        if let Some(avg) = &column.avg {
            out.push_str(&format!(", mean {avg}"));
        }
        out.push('\n');
        if !column.top.is_empty() {
            let common: Vec<String> = column
                .top
                .iter()
                .take(3)
                .map(|(value, count)| format!("{value} ({count})"))
                .collect();
            out.push_str(&format!("      most common: {}\n", common.join(", ")));
        }
    }
    let details = json!({ "columns": profile.len() });
    Ok((out, details))
}

/// The first rows of a table.
fn preview_table(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let name = table_name(arguments)?;
    let limit = arguments.get("limit").and_then(|v| v.as_u64()).unwrap_or(20).min(50) as usize;
    let text = engine_read(state, move |conn| {
        let table = engine::sql_on(conn, &name);
        let (schema, batches) = engine::query_on(conn, &format!("SELECT * FROM {table} LIMIT {limit}"), &[])?;
        Ok(rows_as_text(&schema, &batches, limit))
    })?;
    let details = json!({ "limit": limit });
    Ok((text, details))
}

/// One read-only statement.
fn query(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let sql = arguments
        .get("sql")
        .and_then(|v| v.as_str())
        .ok_or("what should it run?")?
        .trim()
        .trim_end_matches(';')
        .to_string();
    let limit = arguments
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(QUERY_ROW_LIMIT as u64)
        .min(QUERY_ROW_LIMIT as u64) as usize;

    // Only statements that read are allowed, and only from the catalog. The check is
    // here, in the backend, so the model cannot get around it.
    let statements = Parser::parse_sql(&DuckDbDialect, &sql).map_err(|e| format!("that is not valid SQL: {e}"))?;
    if statements.len() != 1 {
        return Err("run one statement at a time".to_string());
    }
    if !matches!(statements[0], Statement::Query(_)) {
        return Err("only SELECT and WITH statements can be run".to_string());
    }
    reads_only_from_the_catalog(&statements[0])?;

    // The cap is part of the statement, so the engine stops producing rows rather than
    // bringing a whole result into memory and trimming it afterwards. The statement is
    // on lines of its own, so that a comment at the end of it ends where it does.
    let capped = format!("SELECT * FROM (\n{sql}\n) AS assistant_query LIMIT {limit}");
    let text = engine_read(state, move |conn| {
        let (schema, batches) = engine::query_on(conn, &capped, &[])?;
        Ok(rows_as_text(&schema, &batches, limit))
    })?;
    let details = json!({ "limit": limit });
    Ok((text, details))
}

/// The table functions that only make rows, and so cannot read anything.
const SAFE_TABLE_FUNCTIONS: [&str; 3] = ["range", "generate_series", "unnest"];
/// The functions that read a file or the environment wherever they are written.
const READERS: [&str; 4] = ["read_text", "read_blob", "getenv", "parquet_bloom_probe"];

/// Whether a statement reads nothing but the tables in the catalog.
///
/// DuckDB reads files and URLs through table functions (`read_csv`, `read_parquet`,
/// `glob`, ...), through a string where a table name goes (`FROM '/etc/passwd'`) and
/// through a few scalar functions (`read_text`). None of those is a write, so the
/// read-only check does not catch them; this one does.
fn reads_only_from_the_catalog(statement: &Statement) -> Result<(), String> {
    struct Check;

    impl Visitor for Check {
        type Break = String;

        fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<String> {
            let function = match factor {
                // A table, or a table function: the two differ only in whether it has arguments.
                TableFactor::Table { name, args, .. } => {
                    if args.is_none() {
                        return check_table_name(name);
                    }
                    name
                }
                TableFactor::Function { name, .. } => name,
                // Something that wraps what the walk goes on into: a subquery, a join, a pivot.
                TableFactor::Derived { .. }
                | TableFactor::NestedJoin { .. }
                | TableFactor::Pivot { .. }
                | TableFactor::Unpivot { .. } => return ControlFlow::Continue(()),
                other => {
                    return ControlFlow::Break(format!("{other} is not something this can read"));
                }
            };
            let name = last_part(function).to_ascii_lowercase();
            if SAFE_TABLE_FUNCTIONS.contains(&name.as_str()) {
                return ControlFlow::Continue(());
            }
            ControlFlow::Break(format!(
                "the {name} function reads files or the network; read the project's tables by the names the catalog shows, and its files with read_file"
            ))
        }

        fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<String> {
            if let Expr::Function(function) = expr {
                let name = last_part(&function.name).to_ascii_lowercase();
                if READERS.contains(&name.as_str()) {
                    return ControlFlow::Break(format!("the {name} function reads a file or the environment, which this cannot do"));
                }
            }
            ControlFlow::Continue(())
        }
    }

    match statement.visit(&mut Check) {
        ControlFlow::Continue(()) => Ok(()),
        ControlFlow::Break(why) => Err(why),
    }
}

/// Whether a table's name is a name and nothing else. A string where a name goes is a
/// file the engine would go and read.
fn check_table_name(name: &ObjectName) -> ControlFlow<String> {
    for part in &name.0 {
        let Some(ident) = part.as_ident() else {
            return ControlFlow::Break(format!("{name} is not a table in the catalog"));
        };
        if ident.quote_style == Some('\'') || ident.value.chars().any(|c| matches!(c, '/' | '\\' | '*' | '?' | '~' | ':')) {
            return ControlFlow::Break(format!(
                "{name} is not a table in the catalog; a file is read by the name the catalog gives it, or with read_file"
            ));
        }
    }
    ControlFlow::Continue(())
}

/// The last part of a name, which is the function's own name when it is qualified.
fn last_part(name: &ObjectName) -> &str {
    name.0.last().and_then(|part| part.as_ident()).map(|ident| ident.value.as_str()).unwrap_or("")
}

/// A cell's source and what it produced.
fn read_cell(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let id = arguments.get("id").and_then(|v| v.as_str()).ok_or("which cell?")?;
    let view = state.view();
    let cell = view.cells.iter().find(|c| c.cell.id == id).ok_or("there is no cell with that id")?;
    let mut out = format!(
        "Cell {} ({}), id {id}, state {:?}\n\n{}",
        view.cells.iter().position(|c| c.cell.id == id).map(|i| i + 1).unwrap_or(0),
        kind_label(cell.cell.kind),
        cell.state,
        cell.cell.source,
    );
    if let Some(error) = &cell.error {
        out.push_str(&format!("\n\nIt failed: {error}"));
    }
    if let Some(problem) = &cell.problem {
        out.push_str(&format!("\n\nThere is a problem with it: {problem}"));
    }
    let details = json!({ "id": id, "kind": kind_label(cell.cell.kind) });
    Ok((out, details))
}

/// The files in the project folder.
fn list_files(state: &AppState) -> Result<(String, Value), String> {
    let project = state.ws.lock().unwrap().project.clone();
    let Some(project) = project else {
        return Ok(("No project is open.".to_string(), json!({ "files": 0 })));
    };
    let mut out = String::new();
    for file in &project.files {
        out.push_str(&format!(
            "{} ({})\n",
            file.path,
            file.view.clone().unwrap_or_else(|| "file".to_string())
        ));
    }
    let details = json!({ "files": project.files.len() });
    Ok((out, details))
}

/// A text file in the project folder.
fn read_file(state: &AppState, arguments: &Value) -> Result<(String, Value), String> {
    let path = arguments.get("path").and_then(|v| v.as_str()).ok_or("which file?")?;
    let limit = arguments.get("maxBytes").and_then(|v| v.as_u64()).unwrap_or(200_000).min(200_000) as usize;
    let full = project_file(state, path)?;
    // Only as much as was asked for is read, so a file of any size costs the same.
    let mut bytes = Vec::new();
    std::fs::File::open(&full)
        .and_then(|file| file.take(limit as u64).read_to_end(&mut bytes))
        .map_err(|e| format!("cannot read that file: {e}"))?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    let details = json!({ "path": path, "bytes": bytes.len() });
    Ok((text, details))
}

/// The notebooks in the project, and which one is in front.
fn list_notebooks(state: &AppState) -> Result<(String, Value), String> {
    let (open, active, project) = {
        let ws = state.ws.lock().unwrap();
        let open: Vec<(Option<String>, String)> = ws
            .notebooks
            .iter()
            .map(|nb| (nb.path.as_ref().map(|p| p.to_string_lossy().to_string()), nb.name.clone()))
            .collect();
        (open, ws.active, ws.project.clone())
    };
    let mut out = String::new();
    for (index, (path, name)) in open.iter().enumerate() {
        out.push_str(&format!(
            "  {name}{} — {}\n",
            if index == active { " (open in front)" } else { " (open)" },
            path.as_deref().unwrap_or("not saved yet"),
        ));
    }
    if let Some(project) = project {
        let closed: Vec<&String> = project
            .notebooks
            .iter()
            .filter(|file| !open.iter().any(|(path, _)| path.as_deref().map(|p| p.ends_with(file.as_str())).unwrap_or(false)))
            .collect();
        if !closed.is_empty() {
            out.push_str("Not open:\n");
            for file in closed {
                out.push_str(&format!("  {file}\n"));
            }
        }
    }
    let details = json!({ "open": open.len(), "active": active });
    Ok((out, details))
}

// ---- Writing ----

/// Adds a cell and puts the text in it.
async fn add_cell(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let kind = match arguments.get("kind").and_then(|v| v.as_str()).unwrap_or("sql") {
        "sql" => CellKind::Sql,
        "python" => CellKind::Python,
        "markdown" => CellKind::Markdown,
        "chart" => CellKind::Chart,
        other => return Err(format!("there is no cell kind called {other}")),
    };
    let source = arguments.get("source").and_then(|v| v.as_str()).unwrap_or("");
    let after = arguments.get("after").and_then(|v| v.as_str());

    let before: Vec<String> = state.view().cells.iter().map(|c| c.cell.id.clone()).collect();
    let view = crate::commands::add_cell(state, kind, after, None);
    let added = view.cells.iter().find(|c| !before.contains(&c.cell.id)).map(|c| c.cell.id.clone());
    let id = added.ok_or("the cell was not added")?;
    if !source.is_empty() && kind != CellKind::Chart {
        crate::commands::set_source(state, &id, source).await?;
    }
    state.emit();
    let number = state.view().cells.iter().position(|c| c.cell.id == id).map(|i| i + 1).unwrap_or(0);
    Ok((
        format!("Added a {} cell as cell {number}, id {id}.", kind_label(kind)),
        json!({ "id": id, "number": number }),
    ))
}

/// Replaces a cell's text.
async fn update_cell(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let id = arguments.get("id").and_then(|v| v.as_str()).ok_or("which cell?")?;
    let source = arguments.get("source").and_then(|v| v.as_str()).ok_or("what should it say?")?;
    crate::commands::set_source(state, id, source).await?;
    state.emit();
    Ok((format!("Cell {id} now reads:\n\n{source}"), json!({ "id": id })))
}

/// Removes a cell.
fn delete_cell(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let id = arguments.get("id").and_then(|v| v.as_str()).ok_or("which cell?")?;
    check(state, "delete_cell", arguments)?;
    crate::commands::delete_cells(state, &[id.to_string()])?;
    state.emit();
    Ok((format!("Deleted cell {id}."), json!({ "id": id })))
}

/// Renames the result of a SQL cell.
fn rename_cell(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let id = arguments.get("id").and_then(|v| v.as_str()).ok_or("which cell?")?;
    let name = arguments.get("name").and_then(|v| v.as_str()).ok_or("what should it be called?")?;
    crate::commands::set_name(state, id, name)?;
    state.emit();
    Ok((format!("Cell {id} now produces {name}."), json!({ "id": id, "name": name })))
}

/// Puts a chart on a chart cell.
fn set_chart(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let id = arguments.get("id").and_then(|v| v.as_str()).ok_or("which cell?")?;
    let spec = arguments.get("spec").cloned().ok_or("what should the chart be?")?;
    let chart: ChartSpec = serde_json::from_value(spec).map_err(|e| format!("that is not a chart: {e}"))?;
    check_chart(state, &chart)?;
    crate::commands::set_chart(state, id, chart)?;
    state.emit();
    Ok((format!("Cell {id} now holds that chart."), json!({ "id": id })))
}

/// Adds a chart cell with its chart in it.
fn add_chart(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let spec = chart_spec(arguments)?;
    check_chart(state, &spec)?;
    let after = arguments.get("after").and_then(|v| v.as_str());
    let before: Vec<String> = state.view().cells.iter().map(|c| c.cell.id.clone()).collect();
    let view = crate::commands::add_chart_cell(state, after, spec.clone())?;
    state.emit();
    let id = view.cells.iter().find(|c| !before.contains(&c.cell.id)).map(|c| c.cell.id.clone()).unwrap_or_default();
    let number = view.cells.iter().position(|c| c.cell.id == id).map(|index| index + 1).unwrap_or(0);
    Ok((
        format!(
            "Added a chart on cell {number}, id {id}: a {} of {} by {}.",
            spec.mark, spec.source, spec.x
        ),
        json!({ "id": id, "number": number, "source": spec.source, "x": spec.x }),
    ))
}

/// Runs cells and waits for the run to finish.
async fn run_cells(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    let ids: Vec<String> = arguments
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    // Checked before anything is run: a cell that is not there would start no run at all.
    check(state, "run_cells", arguments)?;
    crate::runner::run_and_wait(state.clone(), ids.clone()).await?;
    state.emit();

    // Say what happened, cell by cell.
    let view = state.view();
    let mut out = String::new();
    let mut failed = 0;
    for id in &ids {
        let Some(cell) = view.cells.iter().find(|c| &c.cell.id == id) else { continue };
        match cell.state {
            CellState::Ok => out.push_str(&format!("  cell {} ran.\n", cell.cell.name)),
            CellState::Error => {
                failed += 1;
                out.push_str(&format!(
                    "  cell {} failed: {}\n",
                    cell.cell.name,
                    cell.error.as_deref().unwrap_or("unknown")
                ));
            }
            CellState::Blocked => out.push_str(&format!("  cell {} was blocked.\n", cell.cell.name)),
            _ => out.push_str(&format!("  cell {} did not run.\n", cell.cell.name)),
        }
    }
    let details = json!({ "cells": ids.len(), "failed": failed });
    Ok((out, details))
}

/// Writes a text file into the project folder.
fn write_file(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let path = arguments.get("path").and_then(|v| v.as_str()).ok_or("where should it go?")?;
    let contents = arguments.get("contents").and_then(|v| v.as_str()).ok_or("what should it say?")?;
    let full = project_file(state, path)?;
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot make that folder: {e}"))?;
    }
    std::fs::write(&full, contents).map_err(|e| format!("cannot write that file: {e}"))?;
    let details = json!({ "path": path, "bytes": contents.len() });
    Ok((format!("Wrote {path}."), details))
}

/// Opens another notebook in the project, or brings it forward.
fn open_notebook(state: &Arc<AppState>, arguments: &Value) -> Result<(String, Value), String> {
    refuse_while_running(state)?;
    let path = arguments.get("path").and_then(|v| v.as_str()).ok_or("which notebook?")?;
    let full = project_file(state, path)?;
    crate::commands::open_notebook(state, &full)?;
    state.emit();
    Ok((format!("Opened {path}."), json!({ "path": path })))
}

// ---- Helpers ----

/// A change to the notebook waits for the run in flight, rather than racing it.
fn refuse_while_running(state: &AppState) -> Result<(), String> {
    if state.ws.lock().unwrap().running {
        return Err("the notebook is running a cell; wait for it to finish".to_string());
    }
    Ok(())
}

/// The name of a table, as the argument gives it.
fn table_name(arguments: &Value) -> Result<String, String> {
    arguments
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "which table?".to_string())
}

/// The first line of a cell that has something on it, cut on a character.
///
/// The cut is by characters, not bytes: a byte index that falls inside a character
/// would panic, and a cell holds whatever the user typed.
fn first_line(source: &str) -> String {
    let line = source.lines().find(|line| !line.trim().is_empty()).unwrap_or("").trim();
    if line.chars().count() > 80 {
        format!("{}…", line.chars().take(80).collect::<String>())
    } else {
        line.to_string()
    }
}

/// The name of a cell kind, the way the app shows it.
fn kind_label(kind: CellKind) -> &'static str {
    match kind {
        CellKind::Sql => "sql",
        CellKind::Python => "python",
        CellKind::Markdown => "markdown",
        CellKind::Chart => "chart",
    }
}

/// The chart the arguments describe.
fn chart_spec(arguments: &Value) -> Result<ChartSpec, String> {
    let text = |key: &str| arguments.get(key).and_then(|v| v.as_str()).map(str::to_string);
    let source = text("source").ok_or("which table should the chart read?")?;
    let x = text("x").ok_or("which column goes on the x axis?")?;
    let y = text("y").filter(|value| !value.is_empty());
    Ok(ChartSpec {
        source,
        mark: text("mark").unwrap_or_else(|| "bar".to_string()),
        x,
        y,
        color: text("color").filter(|value| !value.is_empty()),
        aggregate: text("aggregate").unwrap_or_else(|| "none".to_string()),
        time_unit: text("time_unit").filter(|value| !value.is_empty() && value != "none"),
        title: text("title").filter(|value| !value.is_empty()),
        sort: text("sort").unwrap_or_else(|| "none".to_string()),
        horizontal: arguments.get("horizontal").and_then(|v| v.as_bool()).unwrap_or(false),
        stacked: arguments.get("stacked").and_then(|v| v.as_bool()).unwrap_or(true),
    })
}

/// Checks that a chart would actually draw.
fn check_chart(state: &AppState, spec: &ChartSpec) -> Result<(), String> {
    if !["bar", "line", "point", "area"].contains(&spec.mark.as_str()) {
        return Err(format!("{} is not a mark; use bar, line, point or area", spec.mark));
    }
    if !["none", "sum", "avg", "count", "median", "min", "max"].contains(&spec.aggregate.as_str()) {
        return Err(format!(
            "{} is not an aggregate; use none, sum, avg, count, median, min or max",
            spec.aggregate
        ));
    }
    if let Some(unit) = &spec.time_unit {
        if !["day", "week", "month", "quarter", "year"].contains(&unit.as_str()) {
            return Err(format!("{unit} is not a time unit; use day, week, month, quarter or year"));
        }
    }
    if !["none", "value_desc", "value_asc", "label"].contains(&spec.sort.as_str()) {
        return Err(format!(
            "{} is not an order; use none, value_desc, value_asc or label",
            spec.sort
        ));
    }

    let source = spec.source.clone();
    let info = engine_read(state, move |conn| {
        let table = engine::sql_on(conn, &source);
        let (schema, _) = engine::query_on(conn, &format!("SELECT * FROM {table} LIMIT 0"), &[])?;
        let columns: Vec<String> = schema.fields().iter().map(|field| field.name().clone()).collect();
        Ok(columns)
    })
    .map_err(|_| format!("there is no table called {}", spec.source))?;
    let columns: Vec<&str> = info.iter().map(|name| name.as_str()).collect();
    if !columns.contains(&spec.x.as_str()) {
        return Err(format!(
            "{} has no column called {}; its columns are: {}",
            spec.source,
            spec.x,
            columns.join(", ")
        ));
    }
    match &spec.y {
        Some(y) if !columns.contains(&y.as_str()) => {
            return Err(format!(
                "{} has no column called {y}; its columns are: {}",
                spec.source,
                columns.join(", ")
            ));
        }
        None if spec.aggregate != "count" => {
            return Err("the chart needs a column on the y axis, or an aggregate of count".to_string());
        }
        _ => {}
    }
    if let Some(color) = &spec.color {
        if !columns.contains(&color.as_str()) {
            return Err(format!(
                "{} has no column called {color}; its columns are: {}",
                spec.source,
                columns.join(", ")
            ));
        }
    }
    Ok(())
}

/// A path inside the project folder. Anything that tries to leave is refused.
fn project_file(state: &AppState, path: &str) -> Result<std::path::PathBuf, String> {
    let project = state.ws.lock().unwrap().project.clone();
    let Some(project) = project else {
        return Err("no project is open".to_string());
    };
    let relative = std::path::Path::new(path);
    if relative.is_absolute() || relative.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err("the file has to be inside the project folder".to_string());
    }
    Ok(std::path::Path::new(&project.path).join(relative))
}

/// Reads on the engine, without ever holding up the notebook or the turn.
///
/// The read waits a moment for the engine and gives up if the notebook is
/// using it. A read that runs long is stopped, and only that read: the
/// notebook's own queries are left alone.
fn engine_read<T: Send + 'static>(
    state: &AppState,
    read: impl FnOnce(&Connection) -> engine::Result<T> + Send + 'static,
) -> Result<T, String> {
    let engine = state.engine.clone();
    let slot = Arc::new(AssistantSlot::default());
    let worker_slot = slot.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = engine.assistant(&worker_slot, READ_WAIT, read);
        let _ = tx.send(result);
    });
    match rx.recv_timeout(READ_LIMIT) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(AssistantRead::Busy)) => {
            Err("the notebook is busy with a query; try again when it has finished".to_string())
        }
        Ok(Err(AssistantRead::Failed(error))) => Err(error),
        Err(_) => {
            state.engine.interrupt_assistant(&slot);
            Err("that took too long and was stopped".to_string())
        }
    }
}

/// The rows of a result, as a markdown table.
fn rows_as_text(schema: &SchemaRef, batches: &[RecordBatch], limit: usize) -> String {
    let names: Vec<String> = schema.fields().iter().map(|field| field.name().clone()).collect();
    let mut out = format!("| {} |\n", names.join(" | "));
    out.push_str(&format!(
        "|{}|\n",
        names.iter().map(|_| " --- ").collect::<Vec<_>>().join("|")
    ));
    let mut rows = 0;
    for batch in batches {
        let formatters: Vec<Option<ArrayFormatter>> = batch
            .columns()
            .iter()
            .map(|column| ArrayFormatter::try_new(column.as_ref(), &FormatOptions::default()).ok())
            .collect();
        for row in 0..batch.num_rows() {
            if rows >= limit {
                return out;
            }
            let cells: Vec<String> = formatters
                .iter()
                .map(|formatter| match formatter {
                    Some(formatter) => formatter.value(row).to_string(),
                    None => String::new(),
                })
                .map(|cell| cell.replace('|', "\\|"))
                .collect();
            out.push_str(&format!("| {} |\n", cells.join(" | ")));
            rows += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;

    use crate::engine::Engine;
    use crate::session::Workspace;
    use crate::sidecar::PythonInfo;

    fn state() -> AppState {
        let engine = Arc::new(Engine::new().unwrap());
        engine
            .execute("CREATE TABLE sales AS SELECT * FROM (VALUES (1, 'North', 10.5), (2, 'West', 20.0)) t(id, region, amount)")
            .unwrap();
        AppState {
            engine,
            ws: Mutex::new(Workspace::default()),
            sidecar: OnceLock::new(),
            agent: OnceLock::new(),
            run_seq: std::sync::atomic::AtomicU64::new(0),
            run_done: Arc::new(tokio::sync::Notify::new()),
            python: Mutex::new(PythonInfo::default()),
            notify: Box::new(|_| {}),
            data_addr: String::new(),
            setting_up: AtomicBool::new(false),
        }
    }

    fn chart(x: &str, y: Option<&str>, aggregate: &str) -> ChartSpec {
        ChartSpec {
            source: "sales".to_string(),
            mark: "bar".to_string(),
            x: x.to_string(),
            y: y.map(str::to_string),
            color: None,
            aggregate: aggregate.to_string(),
            time_unit: None,
            title: None,
            sort: "none".to_string(),
            horizontal: false,
            stacked: true,
        }
    }

    #[test]
    fn the_catalog_is_well_formed() {
        let mut names = Vec::new();
        for spec in all() {
            assert!(!spec.name.is_empty(), "a tool needs a name");
            assert!(!spec.description.is_empty(), "{} needs a description", spec.name);
            let schema: Value = serde_json::from_str(spec.parameters).expect("the schema is JSON");
            assert_eq!(schema["type"], "object", "{} takes an object", spec.name);
            assert!(!names.contains(&spec.name), "{} is listed twice", spec.name);
            names.push(spec.name);
        }
    }

    #[test]
    fn the_catalog_travels_as_json() {
        let catalog = catalog();
        assert_eq!(catalog.len(), all().len());
        for entry in &catalog {
            assert!(entry["name"].is_string());
            assert!(entry["parameters"]["type"] == "object");
        }
    }

    #[test]
    fn a_tool_that_is_turned_off_is_not_offered() {
        let catalog = catalog_without(&["write_file".to_string()]);
        assert_eq!(catalog.len(), all().len() - 1);
        assert!(!catalog.iter().any(|entry| entry["name"] == "write_file"));
    }

    #[test]
    fn every_operation_is_permitted_by_default() {
        for spec in all() {
            assert!(needs_approval(spec, "ask-all"), "{} is not permitted", spec.name);
            assert_eq!(needs_approval(spec, "allow"), spec.name == "query");
            assert_eq!(needs_approval(spec, "ask-writes"), spec.writes || spec.name == "query");
        }
    }

    /// The same state, to hand to something that runs on its own.
    fn shared() -> Arc<AppState> {
        Arc::new(state())
    }

    /// A file outside the engine, holding something the assistant must not be able to read.
    fn secret() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("analyzer-secret-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&path, "the-secret").unwrap();
        path
    }

    #[test]
    fn the_context_shows_the_id_of_every_cell() {
        let state = state();
        let view = crate::commands::add_cell(&state, CellKind::Sql, None, None);
        let id = view.cells[0].cell.id.clone();

        let context = context_block(&state, &[]);
        assert!(context.contains(&format!("id {id}")), "{context}");
        let (listed, _) = list_context(&state).unwrap();
        assert!(listed.contains(&format!("id {id}")), "{listed}");
    }

    #[test]
    fn a_long_first_line_is_cut_on_a_character() {
        let state = state();
        let view = crate::commands::add_cell(&state, CellKind::Markdown, None, None);
        let id = view.cells[0].cell.id.clone();
        // Eighty-one characters, so the eightieth byte falls inside the twenty-seventh.
        state.ws.lock().unwrap().notebook().cell(&id).unwrap().source = "数".repeat(81);

        let (listed, _) = list_context(&state).unwrap();
        assert!(listed.contains(&format!("{}…", "数".repeat(80))), "{listed}");

        // A line that is long in bytes but not in characters is shown whole.
        state.ws.lock().unwrap().notebook().cell(&id).unwrap().source = "数".repeat(27);
        let (listed, _) = list_context(&state).unwrap();
        assert!(listed.contains(&format!("{}\n", "数".repeat(27))), "{listed}");
    }

    #[test]
    fn the_share_of_missing_values_is_told_as_it_is() {
        let state = state();
        state.engine.execute("CREATE TABLE t AS SELECT * FROM (VALUES (1), (2), (NULL)) v(x)").unwrap();
        let (text, _) = profile_table(&state, &json!({ "name": "t" })).unwrap();
        assert!(text.contains("33% missing"), "{text}");
        assert!(!text.contains("3333"), "{text}");
    }

    #[test]
    fn a_query_cannot_read_a_file() {
        let state = state();
        let path = secret();
        let path = path.to_string_lossy();
        let dir = std::env::temp_dir().to_string_lossy().to_string();
        for sql in [
            format!("SELECT * FROM read_text('{path}')"),
            format!("SELECT read_text('{path}')"),
            format!("SELECT * FROM '{path}'"),
            format!("SELECT * FROM read_csv_auto('{path}')"),
            format!("SELECT * FROM glob('{dir}/*')"),
            format!("SELECT getenv('HOME')"),
            format!("WITH x AS (SELECT * FROM read_parquet('{path}')) SELECT * FROM x"),
            format!("SELECT * FROM sales JOIN (SELECT * FROM read_json_auto('{path}')) t ON true"),
        ] {
            let error = query(&state, &json!({ "sql": sql })).unwrap_err();
            assert!(!error.contains("the-secret"), "{sql}: {error}");
        }
        let _ = std::fs::remove_file(path.to_string());
    }

    #[test]
    fn a_query_reads_the_tables_in_the_catalog() {
        let state = state();
        for sql in [
            "SELECT * FROM range(3)",
            "SELECT * FROM unnest([1, 2])",
            "SELECT * FROM (SELECT 1 AS a) t",
            "WITH x AS (SELECT * FROM sales) SELECT count(*) FROM x",
            "SELECT s.region FROM sales s JOIN sales t ON s.id = t.id",
            "SELECT * FROM \"sales\"",
        ] {
            let (text, _) = query(&state, &json!({ "sql": sql })).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert!(!text.is_empty(), "{sql}");
        }
    }

    #[test]
    fn a_query_that_ends_with_a_comment_is_still_run() {
        let state = state();
        let (text, _) = query(&state, &json!({ "sql": "SELECT region FROM sales -- the regions\n" })).unwrap();
        assert!(text.contains("North"), "{text}");
    }

    #[test]
    fn a_query_brings_back_no_more_than_it_was_asked_for() {
        let state = state();
        let (text, _) = query(&state, &json!({ "sql": "SELECT * FROM range(1000000)", "limit": 5 })).unwrap();
        // A header, the line under it, and five rows.
        assert_eq!(text.lines().count(), 7, "{text}");
        assert!(text.contains("| 4 |"), "{text}");
        assert!(!text.contains("| 5 |"), "{text}");
    }

    #[test]
    fn a_file_is_read_only_as_far_as_was_asked() {
        let state = state();
        let project = std::env::temp_dir().join(format!("analyzer-project-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("big.txt"), "x".repeat(5_000_000)).unwrap();
        state.ws.lock().unwrap().project = Some(crate::project::Project {
            path: project.to_string_lossy().to_string(),
            name: "p".to_string(),
            files: Vec::new(),
            notebooks: Vec::new(),
            connections: Vec::new(),
        });

        let (text, details) = read_file(&state, &json!({ "path": "big.txt", "maxBytes": 10 })).unwrap();
        assert_eq!(text.len(), 10);
        assert_eq!(details["bytes"], 10);
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    fn a_cell_that_is_not_there_is_not_deleted_or_run() {
        let state = shared();
        let view = crate::commands::add_cell(&state, CellKind::Sql, None, None);
        let id = view.cells[0].cell.id.clone();

        let error = delete_cell(&state, &json!({ "id": "nope" })).unwrap_err();
        assert!(error.contains("nope"), "{error}");
        assert_eq!(state.view().cells.len(), 1, "the cell is still there");

        let started = Instant::now();
        let error = tauri::async_runtime::block_on(run_cells(&state, &json!({ "ids": ["nope"] }))).unwrap_err();
        assert!(error.contains("nope"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(2), "it did not wait for a run that never started");
        assert_eq!(state.view().cells[0].cell.id, id);
    }

    #[test]
    fn running_cells_waits_for_them_and_comes_back() {
        let state = shared();
        let view = crate::commands::add_cell(&state, CellKind::Sql, None, None);
        let id = view.cells[0].cell.id.clone();
        tauri::async_runtime::block_on(crate::commands::set_source(&state, &id, "SELECT 1 AS one")).unwrap();

        let (text, _) = tauri::async_runtime::block_on(run_cells(&state, &json!({ "ids": [id.clone()] }))).unwrap();
        assert!(text.contains("ran"), "{text}");
        assert_eq!(state.view().cells[0].state, CellState::Ok);
    }

    #[test]
    fn a_chart_of_the_columns_that_are_there_is_allowed() {
        let state = state();
        check_chart(&state, &chart("region", Some("amount"), "sum")).expect("the chart is fine");
    }

    #[test]
    fn a_chart_that_names_a_column_the_table_does_not_have_is_refused() {
        let state = state();
        let error = check_chart(&state, &chart("revenu", Some("amount"), "sum")).unwrap_err();
        assert!(error.contains("revenu"), "the error names the column: {error}");
        assert!(error.contains("id, region, amount"), "the error lists the columns: {error}");
    }

    #[test]
    fn a_chart_with_no_table_is_refused() {
        let state = state();
        let mut spec = chart("region", Some("amount"), "sum");
        spec.source = "nothing".to_string();
        assert!(check_chart(&state, &spec).unwrap_err().contains("nothing"));
    }

    #[test]
    fn a_chart_needs_a_y_column_unless_it_counts() {
        let state = state();
        assert!(check_chart(&state, &chart("region", None, "none")).is_err());
        check_chart(&state, &chart("region", None, "count")).expect("counting needs no column");
    }

    #[test]
    fn a_chart_with_a_mark_that_is_not_one_is_refused() {
        let state = state();
        let mut spec = chart("region", Some("amount"), "sum");
        spec.mark = "pie".to_string();
        assert!(check_chart(&state, &spec).unwrap_err().contains("pie"));
    }

    #[test]
    fn a_read_of_the_engine_brings_back_rows() {
        let state = state();
        let (text, _) = query(&state, &json!({ "sql": "SELECT region, amount FROM sales ORDER BY id" })).unwrap();
        assert!(text.contains("North"), "{text}");
        assert!(text.contains("10.5"), "{text}");
    }

    #[test]
    fn a_statement_that_writes_is_refused() {
        let state = state();
        assert!(query(&state, &json!({ "sql": "DROP TABLE sales" })).unwrap_err().contains("only SELECT"));
        assert!(query(&state, &json!({ "sql": "SELECT 1; SELECT 2" })).unwrap_err().contains("one statement"));
        assert!(state.engine.table_info("sales").is_ok(), "the table is still there");
    }

    #[test]
    fn a_read_gives_up_rather_than_queue_behind_the_notebook() {
        let state = state();
        // Hold the engine the way a long cell would, until this test says otherwise.
        let engine = state.engine.clone();
        let (holding_tx, holding_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            let guard = engine.hold_for_test();
            holding_tx.send(()).unwrap();
            let _ = release_rx.recv();
            drop(guard);
        });
        holding_rx.recv().unwrap();

        let error = describe_table(&state, &json!({ "name": "sales" })).unwrap_err();
        assert!(error.contains("busy"), "{error}");

        // Once the notebook is done, the same read works.
        release_tx.send(()).unwrap();
        holder.join().unwrap();
        assert!(describe_table(&state, &json!({ "name": "sales" })).is_ok());
    }

    #[test]
    fn a_change_is_refused_while_the_notebook_runs() {
        let state = state();
        state.ws.lock().unwrap().running = true;
        assert!(refuse_while_running(&state).unwrap_err().contains("running"));
        state.ws.lock().unwrap().running = false;
        assert!(refuse_while_running(&state).is_ok());
    }
}
