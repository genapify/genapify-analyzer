//! Undo and redo for a notebook's document.
//!
//! Each open notebook keeps two stacks of snapshots. A snapshot holds only what
//! is saved to disk (id, kind, name, source, chart); run state is not history.

use crate::engine::ChartSpec;
use crate::notebook::{Cell, CellKind, Notebook};

const LIMIT: usize = 100;

/// One cell as it is saved to disk.
#[derive(Clone, Debug, PartialEq)]
pub struct DocCell {
    pub id: String,
    pub kind: CellKind,
    pub name: String,
    pub source: String,
    pub chart: Option<ChartSpec>,
}

impl DocCell {
    pub fn of(cell: &Cell) -> Self {
        DocCell {
            id: cell.id.clone(),
            kind: cell.kind,
            name: cell.name.clone(),
            source: cell.source.clone(),
            chart: cell.chart.clone(),
        }
    }
}

/// A notebook as it is saved to disk.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Doc {
    pub cells: Vec<DocCell>,
}

impl Doc {
    pub fn of(nb: &Notebook) -> Self {
        Doc { cells: nb.cells.iter().map(DocCell::of).collect() }
    }
}

/// What a history entry did. Typing is the only kind that is not structural.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Add,
    Delete,
    Move,
    Duplicate,
    Source,
    Name,
    Chart,
}

impl Change {
    /// What to call the change in a menu.
    pub fn label(self, count: usize) -> String {
        let cells = if count == 1 { "cell".to_string() } else { format!("{count} cells") };
        match self {
            Change::Add => format!("add {cells}"),
            Change::Delete => format!("delete {cells}"),
            Change::Move => format!("move {cells}"),
            Change::Duplicate => format!("duplicate {cells}"),
            Change::Source => "typing".to_string(),
            Change::Name => "rename result".to_string(),
            Change::Chart => "chart change".to_string(),
        }
    }

    pub fn is_text(self) -> bool {
        self == Change::Source
    }
}

/// One step: the document as it was, and what changed it.
#[derive(Clone, Debug)]
pub struct Entry {
    pub doc: Doc,
    pub change: Change,
    /// The cell a text edit belongs to, so that typing in it is one step.
    pub cell: Option<String>,
    /// How many cells the change touched.
    pub count: usize,
}

#[derive(Default)]
pub struct History {
    undo: Vec<Entry>,
    redo: Vec<Entry>,
}

impl History {
    /// Records the document as it was before a change. Typing in one cell is
    /// one step however many pauses it takes, so consecutive source edits to
    /// the same cell keep the oldest "before".
    pub fn record(&mut self, before: Doc, change: Change, cell: Option<String>) {
        self.push(before, change, cell, 1);
    }

    /// Records one step that changed several cells at once.
    pub fn record_many(&mut self, before: Doc, change: Change, count: usize) {
        self.push(before, change, None, count);
    }

    fn push(&mut self, doc: Doc, change: Change, cell: Option<String>, count: usize) {
        let same_typing = change == Change::Source
            && self.redo.is_empty()
            && self.undo.last().is_some_and(|top| top.change == Change::Source && top.cell == cell);
        self.redo.clear();
        if same_typing {
            return;
        }
        self.undo.push(Entry { doc, change, cell, count });
        if self.undo.len() > LIMIT {
            self.undo.remove(0);
        }
    }

    /// The state to restore to undo the last change, given the current document.
    pub fn undo(&mut self, current: Doc) -> Option<Entry> {
        let entry = self.undo.pop()?;
        self.redo.push(Entry { doc: current, change: entry.change, cell: entry.cell.clone(), count: entry.count });
        Some(entry)
    }

    /// The state to restore to redo the last undone change.
    pub fn redo(&mut self, current: Doc) -> Option<Entry> {
        let entry = self.redo.pop()?;
        self.undo.push(Entry { doc: current, change: entry.change, cell: entry.cell.clone(), count: entry.count });
        Some(entry)
    }

    pub fn undo_entry(&self) -> Option<&Entry> {
        self.undo.last()
    }

    pub fn redo_entry(&self) -> Option<&Entry> {
        self.redo.last()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(ids: &[&str]) -> Doc {
        Doc {
            cells: ids
                .iter()
                .map(|id| DocCell { id: id.to_string(), kind: CellKind::Sql, name: id.to_string(), source: String::new(), chart: None })
                .collect(),
        }
    }

    #[test]
    fn undo_and_redo_walk_the_same_states() {
        let mut h = History::default();
        h.record(doc(&["a", "b"]), Change::Delete, Some("a".into()));
        h.record(doc(&["b"]), Change::Add, None);

        let first = h.undo(doc(&["b", "c"])).unwrap();
        assert_eq!(first.doc, doc(&["b"]));
        let second = h.undo(doc(&["b"])).unwrap();
        assert_eq!(second.doc, doc(&["a", "b"]));
        assert!(h.undo(doc(&["a", "b"])).is_none());

        let first = h.redo(doc(&["a", "b"])).unwrap();
        assert_eq!(first.doc, doc(&["b"]));
        // One step back and one step forward are both in play: each button names its own step.
        assert_eq!(h.undo_entry().unwrap().change, Change::Delete);
        assert_eq!(h.redo_entry().unwrap().change, Change::Add);

        let second = h.redo(doc(&["b"])).unwrap();
        assert_eq!(second.doc, doc(&["b", "c"]));
        assert!(h.redo(doc(&["b", "c"])).is_none());
        assert_eq!(h.undo_entry().unwrap().change, Change::Add);
    }

    #[test]
    fn typing_in_one_cell_is_one_step() {
        let mut h = History::default();
        h.record(doc(&["a"]), Change::Source, Some("a".into()));
        h.record(doc(&["a1"]), Change::Source, Some("a".into()));
        h.record(doc(&["a2"]), Change::Source, Some("a".into()));
        h.record(doc(&["a3"]), Change::Source, Some("b".into()));

        assert_eq!(h.undo(doc(&["a3b"])).unwrap().doc, doc(&["a3"]));
        assert_eq!(h.undo(doc(&["a3"])).unwrap().doc, doc(&["a"]));
        assert!(h.undo(doc(&["a"])).is_none());
    }

    #[test]
    fn a_new_change_clears_redo() {
        let mut h = History::default();
        h.record(doc(&["a"]), Change::Add, None);
        h.record(doc(&["a", "b"]), Change::Add, None);
        h.undo(doc(&["a", "b", "c"])).unwrap();
        assert!(h.redo_entry().is_some());

        h.record(doc(&["a", "b"]), Change::Delete, Some("b".into()));
        assert!(h.redo_entry().is_none());
    }

    #[test]
    fn typing_after_an_undo_starts_a_new_step() {
        let mut h = History::default();
        h.record(doc(&["a"]), Change::Add, None);
        h.undo(doc(&["a", "b"])).unwrap();
        h.record(doc(&["a", "b"]), Change::Source, Some("a".into()));
        h.record(doc(&["a1", "b"]), Change::Source, Some("a".into()));

        // One step undoes both edits, and the earlier undone step is gone for good.
        assert_eq!(h.undo(doc(&["a2", "b"])).unwrap().doc, doc(&["a", "b"]));
        assert!(h.undo(doc(&["a", "b"])).is_none());
    }

    #[test]
    fn the_stacks_are_bounded() {
        let mut h = History::default();
        for i in 0..LIMIT + 20 {
            h.record(doc(&[&i.to_string()]), Change::Add, None);
        }
        let mut steps = 0;
        while h.undo(Doc::default()).is_some() {
            steps += 1;
        }
        assert_eq!(steps, LIMIT);
    }
}
