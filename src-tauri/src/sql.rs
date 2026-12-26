//! SQL analysis: which names a cell defines and uses, and where its statements split.

use std::collections::HashSet;
use std::ops::ControlFlow;

use serde::{Deserialize, Serialize};
use sqlparser::ast::{FromTable, ObjectName, ObjectNamePart, Query, Statement, Visit, Visitor};
use sqlparser::dialect::DuckDbDialect;
use sqlparser::parser::Parser;

/// What a cell defines and uses. Edges in the notebook graph are derived from this.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Analysis {
    #[serde(default)]
    pub defs: Vec<Def>,
    #[serde(default)]
    pub uses: Vec<String>,
    /// SQL strings passed to `sql("…")` inside a Python cell.
    #[serde(default)]
    pub sql: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// Problems the Python kernel found in the cell's source.
    #[serde(default)]
    pub errors: Vec<String>,
}

/// A name a cell defines. `import` marks an imported alias, which several cells may repeat.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Def {
    pub name: String,
    #[serde(default)]
    pub import: Option<String>,
}

pub struct SqlFacts {
    pub analysis: Analysis,
    pub last_is_query: bool,
}

pub fn analyze(source: &str) -> SqlFacts {
    let statements = match Parser::parse_sql(&DuckDbDialect, source) {
        Ok(s) => s,
        Err(err) => {
            return SqlFacts {
                analysis: Analysis { error: Some(format!("SQL syntax error: {err}")), ..Default::default() },
                last_is_query: false,
            }
        }
    };
    let mut rel = Relations::default();
    let mut defs: Vec<String> = Vec::new();
    for stmt in &statements {
        let _ = stmt.visit(&mut rel);
        match stmt {
            Statement::CreateTable(ct) => push_ident(&mut defs, &ct.name),
            Statement::CreateView(cv) => push_ident(&mut defs, &cv.name),
            Statement::Delete(del) => {
                for name in &del.tables {
                    push_ident(&mut rel.uses, name);
                }
                let tables = match &del.from {
                    FromTable::WithFromKeyword(t) | FromTable::WithoutKeyword(t) => t,
                };
                for t in tables {
                    if let sqlparser::ast::TableFactor::Table { name, .. } = &t.relation {
                        push_ident(&mut rel.uses, name);
                    }
                }
            }
            _ => {}
        }
    }
    rel.uses.retain(|u| !rel.ctes.contains(u) && !defs.contains(u));
    let mut uses: Vec<String> = rel.uses.into_iter().collect();
    uses.sort();
    let last_is_query = statements.last().map(is_query).unwrap_or(false);
    SqlFacts {
        analysis: Analysis {
            defs: defs.into_iter().map(|name| Def { name, import: None }).collect(),
            uses,
            sql: Vec::new(),
            error: None,
            errors: Vec::new(),
        },
        last_is_query,
    }
}

#[derive(Default)]
struct Relations {
    ctes: HashSet<String>,
    uses: HashSet<String>,
}

impl Visitor for Relations {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        if let Some(with) = &query.with {
            for cte in &with.cte_tables {
                self.ctes.insert(cte.alias.name.value.to_lowercase());
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_relation(&mut self, relation: &ObjectName) -> ControlFlow<()> {
        push_ident(&mut self.uses, relation);
        ControlFlow::Continue(())
    }
}

/// Records the last identifier of a possibly qualified name, lower-cased.
fn push_ident(out: &mut impl Extend<String>, name: &ObjectName) {
    if let Some(ident) = name.0.iter().rev().find_map(|p| match p {
        ObjectNamePart::Identifier(i) => Some(i),
        _ => None,
    }) {
        out.extend(std::iter::once(ident.value.to_lowercase()));
    }
}

/// Whether a statement produces rows that can be registered as the cell's result.
fn is_query(stmt: &Statement) -> bool {
    if matches!(stmt, Statement::Query(_)) {
        return true;
    }
    let head = stmt.to_string();
    let head = head.trim_start().to_ascii_uppercase();
    ["SHOW ", "DESCRIBE ", "SUMMARIZE ", "EXPLAIN ", "PRAGMA "].iter().any(|p| head.starts_with(p))
}

/// Whether the last statement of a script produces rows. `None` if the script does not parse.
pub fn last_is_query(source: &str) -> Option<bool> {
    let statements = Parser::parse_sql(&DuckDbDialect, source).ok()?;
    statements.last().map(is_query)
}

/// Splits a script into statements, respecting quotes and comments.
pub fn split_statements(source: &str) -> Vec<String> {
    let chars: Vec<char> = source.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '\'' | '"' => {
                let quote = chars[i];
                i += 1;
                while i < chars.len() {
                    if chars[i] == quote {
                        if chars.get(i + 1) == Some(&quote) {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            '-' if chars.get(i + 1) == Some(&'-') => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '/' if chars.get(i + 1) == Some(&'*') => {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i += 1;
            }
            ';' => {
                let text: String = chars[start..i].iter().collect();
                if !text.trim().is_empty() {
                    out.push(text.trim().to_string());
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail: String = chars[start..].iter().collect();
    if !tail.trim().is_empty() {
        out.push(tail.trim().to_string());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_top_level_semicolons_only() {
        let stmts = split_statements("SELECT ';' AS a; -- c;\nSELECT 2");
        assert_eq!(stmts, vec!["SELECT ';' AS a", "-- c;\nSELECT 2"]);
    }

    #[test]
    fn finds_defs_and_uses() {
        let facts = analyze("CREATE TABLE t AS SELECT * FROM sales JOIN regions USING (id)");
        let defs: Vec<&str> = facts.analysis.defs.iter().map(|d| d.name.as_str()).collect();
        let uses: Vec<&str> = facts.analysis.uses.iter().map(|u| u.as_str()).collect();
        assert_eq!(defs, vec!["t"]);
        assert_eq!(uses, vec!["regions", "sales"]);
        assert!(!facts.last_is_query);
    }

    #[test]
    fn ignores_cte_names() {
        let facts = analyze("WITH recent AS (SELECT * FROM sales) SELECT * FROM recent");
        assert_eq!(facts.analysis.uses, vec!["sales"]);
        assert!(facts.last_is_query);
    }

    #[test]
    fn reports_syntax_errors() {
        let facts = analyze("SELECT * FROM");
        assert!(facts.analysis.error.is_some());
    }

    /// The kernel reports the rules a cell breaks under `errors`, and they must survive.
    #[test]
    fn keeps_the_errors_the_python_kernel_reports() {
        let reply = serde_json::json!({
            "type": "analysis",
            "id": "x",
            "defs": [],
            "uses": [],
            "sql": [],
            "errors": ["cannot change 'df' here: it is defined in another cell."],
        });
        let analysis: Analysis = serde_json::from_value(reply).unwrap();
        assert_eq!(analysis.errors, vec!["cannot change 'df' here: it is defined in another cell."]);
    }
}
