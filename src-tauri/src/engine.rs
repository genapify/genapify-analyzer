//! The DuckDB engine: one connection, one catalog, Arrow in and Arrow out.

use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use arrow_ipc::reader::StreamReader;
use arrow_ipc::writer::StreamWriter;
use duckdb::arrow::array::{
    Array, Decimal128Array, Float32Array, Float64Array, Int16Array, Int32Array, Int64Array, Int8Array, StringArray, UInt16Array,
    UInt32Array, UInt64Array, UInt8Array,
};
use duckdb::arrow::compute::concat_batches;
use duckdb::arrow::datatypes::{DataType, SchemaRef};
use duckdb::arrow::record_batch::RecordBatch;
use duckdb::vtab::arrow::{ArrowBatchRegistration, ArrowVTab};
use duckdb::{params, Connection, InterruptHandle, ToSql};
use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, String>;

fn e(err: impl std::fmt::Display) -> String {
    err.to_string()
}

/// Quotes an identifier so it can be pasted into SQL.
pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Quotes a table name from the catalog, which may be qualified as database.schema.table.
/// A dot inside quotes belongs to the name, so `"2024.sales"` is one name and not two.
pub fn quote_name(name: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in name.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            '.' if !quoted => parts.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    parts.push(current);
    parts.iter().map(|part| quote_ident(&unquote(part))).collect::<Vec<_>>().join(".")
}

/// The name inside its quotes, with the doubled quotes of an escaped one put back.
fn unquote(part: &str) -> String {
    match part.strip_prefix('"').and_then(|p| p.strip_suffix('"')) {
        Some(inner) => inner.replace("\"\"", "\""),
        None => part.to_string(),
    }
}

/// Whether a name can be used as a table name without quoting.
pub fn is_identifier(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.chars().enumerate().all(|(i, c)| c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()))
}

/// Quotes a string literal so it can be pasted into SQL.
pub fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub data_type: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogItem {
    /// Unqualified for the app's own tables, otherwise database.schema.table.
    pub name: String,
    pub kind: String,
    pub rows: Option<i64>,
    /// The attached database a table belongs to, unless it is one of the app's own.
    pub database: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TableInfo {
    pub name: String,
    pub rows: u64,
    pub columns: Vec<ColumnInfo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SortSpec {
    pub column: String,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Filter {
    pub column: String,
    pub op: String,
    #[serde(default)]
    pub value: Option<String>,
}

fn default_limit() -> u64 {
    1000
}

#[derive(Debug, Clone, Deserialize)]
pub struct TableQuery {
    pub name: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_limit")]
    pub limit: u64,
    #[serde(default)]
    pub sort: Option<SortSpec>,
    #[serde(default)]
    pub filters: Vec<Filter>,
}

/// What a chart cell shows. The engine turns it into one aggregated query.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChartSpec {
    pub source: String,
    #[serde(default = "bar")]
    pub mark: String,
    pub x: String,
    #[serde(default)]
    pub y: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default = "none")]
    pub aggregate: String,
    #[serde(default)]
    pub time_unit: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    /// How the categories are ordered: `none` (as the data comes), `value_desc`, `value_asc` or `label`.
    #[serde(default = "none")]
    pub sort: String,
    /// The bars run left to right instead of up.
    #[serde(default)]
    pub horizontal: bool,
    /// Coloured bars stack (true) or sit side by side (false).
    #[serde(default = "yes")]
    pub stacked: bool,
}

fn bar() -> String {
    "bar".to_string()
}

fn none() -> String {
    "none".to_string()
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnProfile {
    pub name: String,
    pub data_type: String,
    pub distinct: u64,
    pub nulls: f64,
    pub min: Option<String>,
    pub max: Option<String>,
    pub avg: Option<String>,
    pub bins: Vec<u64>,
    pub top: Vec<(String, u64)>,
}

pub struct Engine {
    conn: Mutex<Connection>,
    interrupt: Arc<InterruptHandle>,
}

/// Where a read the assistant asked for is, so that stopping it cannot stop the notebook's.
#[derive(Default)]
enum SlotState {
    #[default]
    Idle,
    Waiting,
    Running,
}

/// One read the assistant asked for. Each has its own slot.
#[derive(Default)]
pub struct AssistantSlot {
    state: Mutex<SlotState>,
}

/// Why a read the assistant asked for did not finish.
#[derive(Debug)]
pub enum AssistantRead {
    /// The engine was busy with the notebook for too long.
    Busy,
    /// The statement failed.
    Failed(String),
}

/// Runs a statement on a connection the caller already holds.
pub fn query_on(conn: &Connection, sql: &str, params: &[&dyn ToSql]) -> Result<(SchemaRef, Vec<RecordBatch>)> {
    let mut stmt = conn.prepare(sql).map_err(e)?;
    let mut arrow = stmt.query_arrow(params).map_err(e)?;
    let schema = arrow.get_schema();
    let mut batches = Vec::new();
    while let Some(batch) = arrow.next() {
        batches.push(batch);
    }
    Ok((schema, batches))
}

/// The SQL for a name from the catalog. A name may be qualified as database.schema.name,
/// and a name may also have a dot in it, so it is only read as a qualification when the
/// engine has no object by the whole name.
pub fn sql_on(conn: &Connection, name: &str) -> String {
    if name.contains('.') && has_object_on(conn, name) {
        return quote_ident(name);
    }
    quote_name(name)
}

/// Whether the app's own database has an object by exactly this name.
fn has_object_on(conn: &Connection, name: &str) -> bool {
    let sql = "SELECT count(*) FROM (
        SELECT table_name AS name FROM duckdb_tables() WHERE database_name = 'memory' AND schema_name = 'main' AND table_name = ?
        UNION ALL
        SELECT view_name AS name FROM duckdb_views() WHERE database_name = 'memory' AND schema_name = 'main' AND view_name = ?
    )";
    query_on(conn, sql, &[&name as &dyn ToSql, &name as &dyn ToSql])
        .map(|(_, batches)| batches.first().map(|b| b.num_rows() > 0).unwrap_or(false))
        .unwrap_or(false)
}

/// The catalog, read on a connection the caller already holds.
pub fn catalog_on(conn: &Connection) -> Result<Vec<CatalogItem>> {
    let sql = "SELECT database_name, schema_name, name, kind, rows FROM (
        SELECT database_name, schema_name, table_name AS name, 'table' AS kind, estimated_size AS rows
          FROM duckdb_tables() WHERE NOT internal AND database_name NOT IN ('system', 'temp') AND NOT starts_with(table_name, '_')
        UNION ALL
        SELECT database_name, schema_name, view_name AS name, 'view' AS kind, NULL AS rows
          FROM duckdb_views() WHERE NOT internal AND database_name NOT IN ('system', 'temp') AND NOT starts_with(view_name, '_')
    ) ORDER BY name";
    let (_, batches) = query_on(conn, sql, &[])?;
    catalog_rows(conn, &batches)
}

/// The catalog's rows, with the size of each view.
fn catalog_rows(conn: &Connection, batches: &[RecordBatch]) -> Result<Vec<CatalogItem>> {
    let mut out = Vec::new();
    for b in batches {
        let databases = b.column(0).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
        let schemas = b.column(1).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
        let names = b.column(2).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
        let kinds = b.column(3).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
        let rows = b.column(4).as_any().downcast_ref::<Int64Array>();
        for i in 0..b.num_rows() {
            let (database, schema) = (databases.value(i), schemas.value(i));
            let own = database == "memory" && schema == "main";
            let name = if own { names.value(i).to_string() } else { format!("{database}.{schema}.{}", names.value(i)) };
            let kind = kinds.value(i).to_string();
            // A view has no size of its own, but DuckDB counts the rows it stands for
            // without reading them, so the catalog can tell how big a result is.
            let count = if kind == "view" {
                scalar_u64_on(conn, &format!("SELECT count(*) FROM {}", sql_on(conn, &name))).ok()
            } else {
                rows.filter(|r| !r.is_null(i)).map(|r| r.value(i) as u64)
            };
            out.push(CatalogItem {
                name,
                kind,
                rows: count.map(|n| n as i64),
                database: if own { None } else { Some(database.to_string()) },
            });
        }
    }
    Ok(out)
}

/// The first column of the first row, as a number.
pub fn scalar_u64_on(conn: &Connection, sql: &str) -> Result<u64> {
    let (_, batches) = query_on(conn, sql, &[])?;
    let batch = batches.first().ok_or("query returned no rows")?;
    let col = batch.column(0);
    if let Some(a) = col.as_any().downcast_ref::<Int64Array>() {
        return Ok(a.value(0) as u64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt64Array>() {
        return Ok(a.value(0));
    }
    Err("unexpected scalar type".to_string())
}

/// A column profile, read on a connection the caller already holds.
pub fn profile_on(conn: &Connection, name: &str) -> Result<Vec<ColumnProfile>> {
    let table = sql_on(conn, name);
    let (schema, batches) = query_on(conn, &format!("SUMMARIZE {table}"), &[])?;
    // The summary is read by name: the columns it answers with are not in a fixed order.
    let field = |name: &str| schema.index_of(name).ok();
    let cell = |b: &RecordBatch, name: &str, i: usize| -> Option<String> {
        field(name).and_then(|c| text(b.column(c).as_ref(), i))
    };
    let mut out = Vec::new();
    for b in &batches {
        for i in 0..b.num_rows() {
            let cname = cell(b, "column_name", i).unwrap_or_default();
            let ctype = cell(b, "column_type", i).unwrap_or_default();
            // A column DuckDB will not cast, such as an interval, has no distribution to
            // show, but it must not take the rest of the profile down with it.
            let (bins, top) = distribution_on(conn, &table, &cname, &ctype).unwrap_or_default();
            out.push(ColumnProfile {
                distinct: cell(b, "approx_unique", i).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) as u64,
                nulls: cell(b, "null_percentage", i)
                    .map(|v| v.trim_end_matches('%').parse::<f64>().unwrap_or(0.0))
                    .unwrap_or(0.0),
                min: cell(b, "min", i),
                max: cell(b, "max", i),
                avg: cell(b, "avg", i),
                name: cname,
                data_type: ctype,
                bins,
                top,
            });
        }
    }
    Ok(out)
}

impl Engine {
    pub fn new() -> Result<Self> {
        let conn = Connection::open_in_memory().map_err(e)?;
        conn.register_table_function::<ArrowVTab>("arrow").map_err(e)?;
        let interrupt = conn.interrupt_handle();
        Ok(Self { conn: Mutex::new(conn), interrupt })
    }

    /// Asks DuckDB to abort whatever query is running. Safe to call from any thread.
    pub fn interrupt(&self) {
        self.interrupt.interrupt();
    }

    /// Holds the connection the way a long cell would, for a test.
    #[cfg(test)]
    pub fn hold_for_test(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap()
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| "the engine lock is poisoned".to_string())
    }

    pub fn query(&self, sql: &str, params: &[&dyn ToSql]) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        let conn = self.lock()?;
        query_on(&conn, sql, params)
    }

    /// A read the assistant asked for.
    ///
    /// It waits only so long for the engine, so the assistant never queues behind a
    /// long cell, and it is the only thing `interrupt_assistant` can stop: the
    /// notebook's own queries are left alone.
    pub fn assistant<T>(
        &self,
        slot: &Arc<AssistantSlot>,
        wait: Duration,
        read: impl FnOnce(&Connection) -> Result<T>,
    ) -> std::result::Result<T, AssistantRead> {
        let deadline = Instant::now() + wait;
        *slot.state.lock().unwrap() = SlotState::Waiting;
        let conn = loop {
            match self.conn.try_lock() {
                Ok(guard) => break guard,
                Err(TryLockError::Poisoned(_)) => {
                    *slot.state.lock().unwrap() = SlotState::Idle;
                    return Err(AssistantRead::Failed("the engine lock is poisoned".to_string()));
                }
                Err(TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        *slot.state.lock().unwrap() = SlotState::Idle;
                        return Err(AssistantRead::Busy);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        };
        // From here until the slot says Idle, the engine is running the assistant's
        // read and nothing else, so stopping it stops only that.
        *slot.state.lock().unwrap() = SlotState::Running;
        let result = read(&conn);
        *slot.state.lock().unwrap() = SlotState::Idle;
        drop(conn);
        result.map_err(AssistantRead::Failed)
    }

    /// Stops the read the assistant is running, if it is the one on the engine.
    pub fn interrupt_assistant(&self, slot: &Arc<AssistantSlot>) {
        let state = slot.state.lock().unwrap();
        if matches!(*state, SlotState::Running) {
            self.interrupt.interrupt();
        }
    }

    pub fn execute(&self, sql: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute_batch(sql).map_err(e)
    }

    /// The SQL for a name from the catalog. A name may be qualified as database.schema.name,
    /// and a name may also have a dot in it, so it is only read as a qualification when the
    /// engine has no object by the whole name.
    fn sql(&self, name: &str) -> String {
        let conn = self.lock();
        match conn {
            Ok(conn) => sql_on(&conn, name),
            Err(_) => quote_name(name),
        }
    }

    /// Whether a single statement produces rows.
    pub fn returns_rows(&self, sql: &str) -> Result<bool> {
        let conn = self.lock()?;
        let stmt = conn.prepare(sql).map_err(e)?;
        Ok(stmt.column_count() > 0)
    }

    pub fn scalar_u64(&self, sql: &str) -> Result<u64> {
        let conn = self.lock()?;
        scalar_u64_on(&conn, sql)
    }

    /// Runs every statement in `source`. If the last one produces rows, it is
    /// registered as a view called `name` and described.
    pub fn run_sql(&self, source: &str, name: &str) -> Result<Option<TableInfo>> {
        let stmts = crate::sql::split_statements(source);
        let Some((last, head)) = stmts.split_last() else {
            return Ok(None);
        };
        if !head.is_empty() {
            // One statement at a time. A `--` comment ends at the newline after it, and the
            // splitter has already taken that newline away, so a batch would let the comment
            // swallow the statement that follows it.
            for stmt in head {
                self.execute(stmt)?;
            }
        }
        let produces_rows = match crate::sql::last_is_query(last) {
            Some(query) => query,
            None => self.returns_rows(last)?,
        };
        if !produces_rows {
            self.execute(last)?;
            return Ok(None);
        }
        let view = format!("CREATE OR REPLACE VIEW {} AS {last}", quote_ident(name));
        match self.execute(&view) {
            Ok(()) => return self.table_info(name).map(Some),
            Err(err) => {
                // A statement such as PRAGMA cannot be the body of a view, so its rows are
                // kept in a table instead. A query that is simply wrong fails both ways, and
                // the first error is the one worth showing.
                let (schema, batches) = self.query(last, &[]).map_err(|_| err)?;
                self.register_arrow(name, schema, &batches)?;
                return self.table_info(name).map(Some);
            }
        }
    }

    /// Replaces `name` with the contents of an Arrow stream.
    pub fn register_arrow(&self, name: &str, schema: SchemaRef, batches: &[RecordBatch]) -> Result<()> {
        let batch = match batches {
            [] => RecordBatch::new_empty(schema),
            [single] => single.clone(),
            many => concat_batches(&schema, many).map_err(e)?,
        };
        let conn = self.lock()?;
        let registration = ArrowBatchRegistration::new(batch);
        let sql = format!("CREATE OR REPLACE TABLE {} AS SELECT * FROM arrow(?)", quote_ident(name));
        conn.execute(&sql, params![&registration]).map_err(e)?;
        Ok(())
    }

    /// Everything that can be queried: the app's own tables and views, and those of attached databases.
    pub fn catalog(&self) -> Result<Vec<CatalogItem>> {
        let conn = self.lock()?;
        catalog_on(&conn)
    }

    /// The names of the attached databases.
    pub fn attached(&self) -> Result<Vec<String>> {
        let (_, batches) = self.query("SELECT database_name FROM duckdb_databases() WHERE NOT internal AND database_name NOT IN ('memory', 'system', 'temp')", &[])?;
        let mut out = Vec::new();
        for b in &batches {
            let names = b.column(0).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            for i in 0..b.num_rows() {
                out.push(names.value(i).to_string());
            }
        }
        Ok(out)
    }

    /// The tables and views in the app's own database, as (name, kind). Cells put their results here.
    pub fn own_objects(&self) -> Result<Vec<(String, String)>> {
        let sql = "SELECT table_name AS name, 'table' AS kind FROM duckdb_tables() WHERE database_name = 'memory' AND schema_name = 'main' AND NOT internal
            UNION ALL
            SELECT view_name AS name, 'view' AS kind FROM duckdb_views() WHERE database_name = 'memory' AND schema_name = 'main' AND NOT internal";
        let (_, batches) = self.query(sql, &[])?;
        let mut out = Vec::new();
        for b in &batches {
            let names = b.column(0).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            let kinds = b.column(1).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            for i in 0..b.num_rows() {
                out.push((names.value(i).to_string(), kinds.value(i).to_string()));
            }
        }
        Ok(out)
    }

    pub fn table_info(&self, name: &str) -> Result<TableInfo> {
        let rows = self.scalar_u64(&format!("SELECT count(*) FROM {}", self.sql(name)))?;
        Ok(TableInfo { name: name.to_string(), rows, columns: self.table_columns(name)? })
    }

    /// A table's columns, without counting its rows.
    pub fn table_columns(&self, name: &str) -> Result<Vec<ColumnInfo>> {
        let (schema, _) = self.query(&format!("SELECT * FROM {} LIMIT 0", self.sql(name)), &[])?;
        Ok(schema
            .fields()
            .iter()
            .map(|f| ColumnInfo { name: f.name().clone(), data_type: f.data_type().to_string() })
            .collect())
    }

    /// A window of rows for the grid. Sorting and filtering are pushed down.
    pub fn fetch(&self, q: &TableQuery) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        let mut sql = format!("SELECT * FROM {}", self.sql(&q.name));
        if !q.filters.is_empty() {
            let preds: Vec<String> = q.filters.iter().map(filter_sql).collect();
            sql.push_str(" WHERE ");
            sql.push_str(&preds.join(" AND "));
        }
        if let Some(s) = &q.sort {
            sql.push_str(&format!(" ORDER BY {} {}", quote_ident(&s.column), if s.desc { "DESC" } else { "ASC" }));
        }
        sql.push_str(&format!(" LIMIT {} OFFSET {}", q.limit, q.offset));
        self.query(&sql, &[])
    }

    /// How many rows the table has once the filters are applied.
    pub fn count(&self, q: &TableQuery) -> Result<u64> {
        let mut sql = format!("SELECT count(*) FROM {}", self.sql(&q.name));
        if !q.filters.is_empty() {
            let preds: Vec<String> = q.filters.iter().map(filter_sql).collect();
            sql.push_str(" WHERE ");
            sql.push_str(&preds.join(" AND "));
        }
        self.scalar_u64(&sql)
    }

    /// The rows behind a chart: x, optional colour, and y, aggregated in DuckDB.
    pub fn chart_data(&self, spec: &ChartSpec) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        self.query(&chart_sql(spec, &self.sql(&spec.source)), &[])
    }

    pub fn profile(&self, name: &str) -> Result<Vec<ColumnProfile>> {
        let conn = self.lock()?;
        profile_on(&conn, name)
    }
}

/// Twelve equal-width bins for numbers and dates, the most frequent values otherwise.
fn distribution_on(conn: &Connection, table: &str, column: &str, ctype: &str) -> Result<(Vec<u64>, Vec<(String, u64)>)> {
        let t = table.to_string();
        let c = quote_ident(column);
        let lower = ctype.to_lowercase();
        // An interval holds "int" and casts to nothing DuckDB will make a number of, so it is
        // left out of both.
        let interval = lower.contains("interval");
        let numeric = !interval && ["int", "float", "double", "decimal", "real"].iter().any(|k| lower.contains(k));
        let temporal = !interval && (lower.contains("date") || lower.contains("time"));
        if numeric || temporal {
            let expr = if temporal { format!("epoch(CAST({c} AS TIMESTAMP))") } else { format!("CAST({c} AS DOUBLE)") };
            let (_, bounds) = query_on(conn, &format!("SELECT min({expr}), max({expr}) FROM {t}"), &[])?;
            let Some(b) = bounds.first() else { return Ok((vec![], vec![])) };
            let (Some(lo), Some(hi)) = (num(b.column(0).as_ref(), 0), num(b.column(1).as_ref(), 0)) else {
                return Ok((vec![], vec![]));
            };
            let range = hi - lo;
            if range <= 0.0 {
                return Ok((vec![], vec![]));
            }
            let sql = format!(
                "SELECT floor(({expr} - {lo}) / {range} * 12) AS b, count(*) FROM {t} WHERE {c} IS NOT NULL GROUP BY 1"
            );
            let (_, rows) = query_on(conn, &sql, &[])?;
            let mut bins = vec![0u64; 12];
            for r in &rows {
                for i in 0..r.num_rows() {
                    let k = num(r.column(0).as_ref(), i).unwrap_or(-1.0);
                    if k >= 0.0 {
                        bins[(k as usize).min(11)] += num(r.column(1).as_ref(), i).unwrap_or(0.0) as u64;
                    }
                }
            }
            return Ok((bins, vec![]));
        }
        let sql = format!(
            "SELECT CAST({c} AS VARCHAR) AS v, count(*) FROM {t} WHERE {c} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 8"
        );
        let (_, rows) = query_on(conn, &sql, &[])?;
        let mut top = Vec::new();
        for r in &rows {
            for i in 0..r.num_rows() {
                if let Some(v) = text(r.column(0).as_ref(), i) {
                    top.push((v, num(r.column(1).as_ref(), i).unwrap_or(0.0) as u64));
                }
            }
        }
        Ok((vec![], top))
    }

pub fn to_ipc(schema: &SchemaRef, batches: &[RecordBatch]) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut writer = StreamWriter::try_new(&mut buf, schema.as_ref()).map_err(e)?;
    for batch in batches {
        writer.write(batch).map_err(e)?;
    }
    writer.finish().map_err(e)?;
    drop(writer);
    Ok(buf)
}

pub fn from_ipc(bytes: &[u8]) -> Result<(SchemaRef, Vec<RecordBatch>)> {
    let reader = StreamReader::try_new(bytes, None).map_err(e)?;
    let schema = reader.schema();
    let mut batches = Vec::new();
    for batch in reader {
        batches.push(batch.map_err(e)?);
    }
    Ok((schema, batches))
}

fn filter_sql(f: &Filter) -> String {
    let c = quote_ident(&f.column);
    let v = quote_literal(f.value.as_deref().unwrap_or(""));
    match f.op.as_str() {
        "eq" => format!("{c} = {v}"),
        "neq" => format!("{c} <> {v}"),
        "contains" => format!("CAST({c} AS VARCHAR) ILIKE '%' || {v} || '%'"),
        "gt" => format!("{c} > {v}"),
        "gte" => format!("{c} >= {v}"),
        "lt" => format!("{c} < {v}"),
        "lte" => format!("{c} <= {v}"),
        "is_null" => format!("{c} IS NULL"),
        "not_null" => format!("{c} IS NOT NULL"),
        _ => "TRUE".to_string(),
    }
}

fn chart_sql(spec: &ChartSpec, source: &str) -> String {
    let t = source.to_string();
    let x = quote_ident(&spec.x);
    let unit = spec.time_unit.as_deref().filter(|u| !u.is_empty() && *u != "none");
    let xexpr = match unit {
        Some(u) => format!("date_trunc({}, {x})", quote_literal(u)),
        None => x.clone(),
    };
    let y = quote_ident(spec.y.as_deref().unwrap_or(""));
    let aggregated = spec.aggregate != "none";
    let yexpr = match spec.aggregate.as_str() {
        "count" => "count(*)".to_string(),
        a @ ("sum" | "avg" | "median" | "min" | "max") => format!("{a}({y})"),
        _ => y.clone(),
    };
    let mut select = vec![format!("{xexpr} AS x")];
    let mut group = vec![xexpr];
    if let Some(c) = spec.color.as_deref().filter(|c| !c.is_empty()) {
        let c = quote_ident(c);
        select.push(format!("{c} AS color"));
        group.push(c);
    }
    select.push(format!("{yexpr} AS y"));
    let mut sql = format!("SELECT {} FROM {t}", select.join(", "));
    if aggregated {
        sql.push_str(&format!(" GROUP BY {} ORDER BY x", group.join(", ")));
        if let Some(c) = spec.color.as_deref().filter(|c| !c.is_empty()) {
            sql.push_str(&format!(", {}", quote_ident(c)));
        }
        sql.push_str(" LIMIT 500");
    } else {
        sql.push_str(" LIMIT 5000");
    }
    sql
}

fn text(col: &dyn Array, i: usize) -> Option<String> {
    if col.is_null(i) {
        return None;
    }
    if let Some(a) = col.as_any().downcast_ref::<StringArray>() {
        return Some(a.value(i).to_string());
    }
    num(col, i).map(|v| v.to_string())
}

fn num(col: &dyn Array, i: usize) -> Option<f64> {
    if col.is_null(i) {
        return None;
    }
    if let Some(a) = col.as_any().downcast_ref::<Float64Array>() {
        return Some(a.value(i));
    }
    if let Some(a) = col.as_any().downcast_ref::<Float32Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<Int64Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<Int32Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<Int16Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<Int8Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt64Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt32Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt16Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt8Array>() {
        return Some(a.value(i) as f64);
    }
    // DuckDB's decimals come back as 128-bit numbers with a scale: 5000 with a scale of two
    // is 50.00.
    if let Some(a) = col.as_any().downcast_ref::<Decimal128Array>() {
        let scale = match a.data_type() {
            DataType::Decimal128(_, scale) => *scale,
            _ => 0,
        };
        return Some(a.value(i) as f64 / 10f64.powi(scale as i32));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine() -> Engine {
        let e = Engine::new().unwrap();
        e.execute("CREATE TABLE sales AS SELECT * FROM (VALUES (1, 'North', 10.5), (2, 'West', 20.0), (3, 'North', 5.25)) t(id, region, amount)").unwrap();
        e
    }

    fn rows(batches: &[RecordBatch]) -> usize {
        batches.iter().map(|b| b.num_rows()).sum()
    }

    #[test]
    fn registers_the_result_of_a_query_cell() {
        let e = engine();
        let info = e.run_sql("SELECT region, sum(amount) AS total FROM sales GROUP BY 1 ORDER BY 2 DESC", "top").unwrap().unwrap();
        assert_eq!(info.name, "top");
        assert_eq!(info.rows, 2);
        assert_eq!(info.columns.len(), 2);
        let q = TableQuery { name: "top".into(), offset: 0, limit: 10, sort: None, filters: vec![] };
        let (schema, batches) = e.fetch(&q).unwrap();
        let (_, back) = from_ipc(&to_ipc(&schema, &batches).unwrap()).unwrap();
        assert_eq!(rows(&back), 2);
    }

    #[test]
    fn runs_statements_that_have_no_result() {
        let e = engine();
        assert!(e.run_sql("CREATE TABLE t AS SELECT 1 AS a", "q1").unwrap().is_none());
        assert!(e.table_info("q1").is_err());
    }

    /// A statement that cannot be the body of a view still keeps its rows.
    #[test]
    fn a_statement_that_cannot_be_a_view_keeps_its_rows() {
        let e = engine();
        let info = e.run_sql("PRAGMA version", "v").unwrap().unwrap();
        assert!(info.rows >= 1);
        // A query that is simply wrong fails, and says why.
        assert!(e.run_sql("SELECT * FROM nowhere", "w").is_err());
    }

    #[test]
    fn a_comment_at_the_end_of_a_statement_does_not_eat_the_next_one() {
        let e = engine();
        e.run_sql("SELECT 1 AS a -- note\n;\nCREATE TABLE made AS SELECT 2 AS b;\nSELECT * FROM made", "q1").unwrap();
        assert_eq!(e.table_info("made").unwrap().rows, 1);
    }

    #[test]
    fn pushes_sorting_and_filtering_down() {
        let e = engine();
        let q = TableQuery {
            name: "sales".into(),
            offset: 0,
            limit: 10,
            sort: Some(SortSpec { column: "amount".into(), desc: true }),
            filters: vec![Filter { column: "region".into(), op: "eq".into(), value: Some("North".into()) }],
        };
        assert_eq!(rows(&e.fetch(&q).unwrap().1), 2);
        assert_eq!(e.count(&q).unwrap(), 2);
    }

    #[test]
    fn lists_tables_and_views() {
        let e = engine();
        e.run_sql("SELECT * FROM sales", "v").unwrap();
        let catalog = e.catalog().unwrap();
        assert!(catalog.iter().any(|i| i.name == "sales" && i.kind == "table"));
        assert!(catalog.iter().any(|i| i.name == "v" && i.kind == "view"));
    }

    /// A view is a result the user made, so the catalog says how big it is.
    #[test]
    fn a_view_in_the_catalog_has_a_row_count() {
        let e = engine();
        e.run_sql("SELECT * FROM sales", "v").unwrap();
        let catalog = e.catalog().unwrap();
        let view = catalog.iter().find(|i| i.name == "v").unwrap();
        assert_eq!(view.rows, Some(3));
    }

    #[test]
    fn profiles_columns() {
        let e = engine();
        let profile = e.profile("sales").unwrap();
        assert_eq!(profile.len(), 3);
        let amount = profile.iter().find(|c| c.name == "amount").unwrap();
        assert_eq!(amount.distinct, 3);
        assert_eq!(amount.bins.iter().sum::<u64>(), 3);
        let region = profile.iter().find(|c| c.name == "region").unwrap();
        assert_eq!(region.top.len(), 2);
    }

    /// The summary counts the nulls and the distinct values, which are not the row count.
    #[test]
    fn the_profile_counts_nulls_and_distinct_values() {
        let e = engine();
        e.execute("CREATE TABLE t AS SELECT * FROM (VALUES (1, 'North', 10.5), (2, 'North', NULL), (3, 'West', 20.0)) v(id, region, amount)").unwrap();
        let profile = e.profile("t").unwrap();
        let amount = profile.iter().find(|c| c.name == "amount").unwrap();
        assert_eq!(amount.distinct, 2);
        assert!((amount.nulls - 33.33).abs() < 0.1, "nulls was {}", amount.nulls);
        let region = profile.iter().find(|c| c.name == "region").unwrap();
        assert_eq!(region.distinct, 2);
    }

    /// A column DuckDB will not cast must not take the rest of the profile down with it.
    #[test]
    fn an_interval_column_does_not_take_the_profile_down() {
        let e = engine();
        e.execute("CREATE TABLE t AS SELECT INTERVAL 3 DAY AS iv, 1 AS n").unwrap();
        let profile = e.profile("t").unwrap();
        assert_eq!(profile.len(), 2);
        let iv = profile.iter().find(|c| c.name == "iv").unwrap();
        assert_eq!(iv.data_type, "INTERVAL");
    }

    /// A dot inside a name belongs to the name, and not to a qualification.
    #[test]
    fn a_name_with_a_dot_in_it_is_one_name() {
        let e = engine();
        e.execute("CREATE TABLE \"2024.sales\" AS SELECT 1 AS a").unwrap();
        assert_eq!(e.table_info("2024.sales").unwrap().rows, 1);
        // A name that is qualified is still read as a qualification.
        assert_eq!(quote_name("db.main.users"), "\"db\".\"main\".\"users\"");
    }

    #[test]
    fn aggregates_chart_data() {
        let e = engine();
        let spec = ChartSpec {
            source: "sales".into(),
            mark: "bar".into(),
            x: "region".into(),
            y: Some("amount".into()),
            color: None,
            aggregate: "sum".into(),
            time_unit: None,
            title: None,
            sort: "none".to_string(),
            horizontal: false,
            stacked: true,
        };
        assert_eq!(rows(&e.chart_data(&spec).unwrap().1), 2);
    }

    #[test]
    fn registers_arrow_data_as_a_table() {
        let e = engine();
        let (schema, batches) = e.query("SELECT * FROM sales", &[]).unwrap();
        let (schema, batches) = from_ipc(&to_ipc(&schema, &batches).unwrap()).unwrap();
        e.register_arrow("frame", schema, &batches).unwrap();
        assert_eq!(e.table_info("frame").unwrap().rows, 3);
    }

    /// The assistant's read waits behind the notebook's query. Asking the engine to stop the
    /// assistant's read must then leave the notebook's query alone, and the read must run
    /// when the notebook is done.
    #[test]
    fn stopping_the_assistants_read_does_not_stop_the_notebooks() {
        let engine = Arc::new(Engine::new().unwrap());
        engine.execute("CREATE TABLE t AS SELECT range AS i FROM range(1000)").unwrap();
        let held = engine.hold_for_test();

        let slot = Arc::new(AssistantSlot::default());
        let worker_engine = engine.clone();
        let worker_slot = slot.clone();
        let (waiting_tx, waiting_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            waiting_tx.send(()).unwrap();
            let result = worker_engine.assistant(&worker_slot, Duration::from_secs(5), |conn| scalar_u64_on(conn, "SELECT count(*) FROM t"));
            let _ = done_rx.recv();
            result
        });
        waiting_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(100));

        engine.interrupt_assistant(&slot);
        drop(held);
        done_tx.send(()).unwrap();
        let result = worker.join().unwrap();
        assert!(matches!(result, Ok(1000)), "the read went through: {result:?}");
    }
}

