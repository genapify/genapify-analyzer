//! The DuckDB engine: one connection, one catalog, Arrow in and Arrow out.

use std::sync::{Arc, Mutex, MutexGuard};

use arrow_ipc::reader::StreamReader;
use arrow_ipc::writer::StreamWriter;
use duckdb::arrow::array::{Array, Float64Array, Int64Array, StringArray, UInt64Array};
use duckdb::arrow::compute::concat_batches;
use duckdb::arrow::datatypes::SchemaRef;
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
pub fn quote_name(name: &str) -> String {
    name.split('.').map(quote_ident).collect::<Vec<_>>().join(".")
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

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| "the engine lock is poisoned".to_string())
    }

    pub fn query(&self, sql: &str, params: &[&dyn ToSql]) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(sql).map_err(e)?;
        let mut arrow = stmt.query_arrow(params).map_err(e)?;
        let schema = arrow.get_schema();
        let mut batches = Vec::new();
        while let Some(batch) = arrow.next() {
            batches.push(batch);
        }
        Ok((schema, batches))
    }

    pub fn execute(&self, sql: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute_batch(sql).map_err(e)
    }

    /// Whether a single statement produces rows.
    pub fn returns_rows(&self, sql: &str) -> Result<bool> {
        let conn = self.lock()?;
        let stmt = conn.prepare(sql).map_err(e)?;
        Ok(stmt.column_count() > 0)
    }

    pub fn scalar_u64(&self, sql: &str) -> Result<u64> {
        let (_, batches) = self.query(sql, &[])?;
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

    /// Runs every statement in `source`. If the last one produces rows, it is
    /// registered as a view called `name` and described.
    pub fn run_sql(&self, source: &str, name: &str) -> Result<Option<TableInfo>> {
        let stmts = crate::sql::split_statements(source);
        let Some((last, head)) = stmts.split_last() else {
            return Ok(None);
        };
        if !head.is_empty() {
            let batch: String = head.iter().map(|s| format!("{s}; ")).collect();
            self.execute(&batch)?;
        }
        let produces_rows = match crate::sql::last_is_query(last) {
            Some(query) => query,
            None => self.returns_rows(last)?,
        };
        if !produces_rows {
            self.execute(last)?;
            return Ok(None);
        }
        self.execute(&format!("CREATE OR REPLACE VIEW {} AS {last}", quote_ident(name)))?;
        self.table_info(name).map(Some)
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
        let sql = "SELECT database_name, schema_name, name, kind, rows FROM (
            SELECT database_name, schema_name, table_name AS name, 'table' AS kind, estimated_size AS rows
              FROM duckdb_tables() WHERE NOT internal AND database_name NOT IN ('system', 'temp') AND NOT starts_with(table_name, '_')
            UNION ALL
            SELECT database_name, schema_name, view_name AS name, 'view' AS kind, NULL AS rows
              FROM duckdb_views() WHERE NOT internal AND database_name NOT IN ('system', 'temp') AND NOT starts_with(view_name, '_')
        ) ORDER BY name";
        let (_, batches) = self.query(sql, &[])?;
        let mut out = Vec::new();
        for b in &batches {
            let databases = b.column(0).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            let schemas = b.column(1).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            let names = b.column(2).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            let kinds = b.column(3).as_any().downcast_ref::<StringArray>().ok_or("unexpected catalog type")?;
            let rows = b.column(4).as_any().downcast_ref::<Int64Array>();
            for i in 0..b.num_rows() {
                let (database, schema) = (databases.value(i), schemas.value(i));
                let own = database == "memory" && schema == "main";
                out.push(CatalogItem {
                    name: if own { names.value(i).to_string() } else { format!("{database}.{schema}.{}", names.value(i)) },
                    kind: kinds.value(i).to_string(),
                    rows: rows.filter(|r| !r.is_null(i)).map(|r| r.value(i)),
                    database: if own { None } else { Some(database.to_string()) },
                });
            }
        }
        Ok(out)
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
        let rows = self.scalar_u64(&format!("SELECT count(*) FROM {}", quote_name(name)))?;
        Ok(TableInfo { name: name.to_string(), rows, columns: self.table_columns(name)? })
    }

    /// A table's columns, without counting its rows.
    pub fn table_columns(&self, name: &str) -> Result<Vec<ColumnInfo>> {
        let (schema, _) = self.query(&format!("SELECT * FROM {} LIMIT 0", quote_name(name)), &[])?;
        Ok(schema
            .fields()
            .iter()
            .map(|f| ColumnInfo { name: f.name().clone(), data_type: f.data_type().to_string() })
            .collect())
    }

    /// A window of rows for the grid. Sorting and filtering are pushed down.
    pub fn fetch(&self, q: &TableQuery) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        let mut sql = format!("SELECT * FROM {}", quote_name(&q.name));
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
        let mut sql = format!("SELECT count(*) FROM {}", quote_name(&q.name));
        if !q.filters.is_empty() {
            let preds: Vec<String> = q.filters.iter().map(filter_sql).collect();
            sql.push_str(" WHERE ");
            sql.push_str(&preds.join(" AND "));
        }
        self.scalar_u64(&sql)
    }

    /// The rows behind a chart: x, optional colour, and y, aggregated in DuckDB.
    pub fn chart_data(&self, spec: &ChartSpec) -> Result<(SchemaRef, Vec<RecordBatch>)> {
        self.query(&chart_sql(spec), &[])
    }

    pub fn profile(&self, name: &str) -> Result<Vec<ColumnProfile>> {
        let (_, batches) = self.query(&format!("SUMMARIZE {}", quote_name(name)), &[])?;
        let mut out = Vec::new();
        for b in &batches {
            for i in 0..b.num_rows() {
                let cname = text(b.column(0).as_ref(), i).unwrap_or_default();
                let ctype = text(b.column(1).as_ref(), i).unwrap_or_default();
                let (bins, top) = self.distribution(name, &cname, &ctype)?;
                out.push(ColumnProfile {
                    distinct: text(b.column(4).as_ref(), i).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) as u64,
                    nulls: text(b.column(11).as_ref(), i)
                        .map(|v| v.trim_end_matches('%').parse::<f64>().unwrap_or(0.0))
                        .unwrap_or(0.0),
                    min: text(b.column(2).as_ref(), i),
                    max: text(b.column(3).as_ref(), i),
                    avg: text(b.column(5).as_ref(), i),
                    name: cname,
                    data_type: ctype,
                    bins,
                    top,
                });
            }
        }
        Ok(out)
    }

    /// Twelve equal-width bins for numbers and dates, the most frequent values otherwise.
    fn distribution(&self, table: &str, column: &str, ctype: &str) -> Result<(Vec<u64>, Vec<(String, u64)>)> {
        let t = quote_name(table);
        let c = quote_ident(column);
        let lower = ctype.to_lowercase();
        let numeric = ["int", "float", "double", "decimal", "real"].iter().any(|k| lower.contains(k));
        let temporal = lower.contains("date") || lower.contains("time");
        if numeric || temporal {
            let expr = if temporal { format!("epoch(CAST({c} AS TIMESTAMP))") } else { format!("CAST({c} AS DOUBLE)") };
            let (_, bounds) = self.query(&format!("SELECT min({expr}), max({expr}) FROM {t}"), &[])?;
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
            let (_, rows) = self.query(&sql, &[])?;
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
        let (_, rows) = self.query(&sql, &[])?;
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

fn chart_sql(spec: &ChartSpec) -> String {
    let t = quote_name(&spec.source);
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
    if let Some(a) = col.as_any().downcast_ref::<Int64Array>() {
        return Some(a.value(i) as f64);
    }
    if let Some(a) = col.as_any().downcast_ref::<UInt64Array>() {
        return Some(a.value(i) as f64);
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
}

