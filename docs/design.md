# Design

Decided on 2026-12-23. The tech stack is in `docs/tech-stack.md`. The wireframe is `docs/wireframes/column-layout.html`.

## Layout

Four columns, all resizable. The outer two collapse to an icon rail.

| # | Column | Holds |
|---|---|---|
| 1 | Sources (collapsible) | Project notebooks, data files, database connections, the catalog of tables and views, and a cell outline. |
| 2 | Notebook | SQL, Python and Markdown cells with inline output previews. Open notebooks appear as tabs at the top. |
| 3 | Explorer | One pinned result at a time: full table, chart builder, column profile. Several pinned results stay open as tabs. |
| 4 | Assistant (collapsible) | Chat shell. Mock only in v1; agents come later. |

The app is project-based: you open a folder, and its notebooks, files and connections appear in Sources.

## Execution model

Reactive, in the style of marimo, triggered on demand.

- **Graph, not script.** Every name has exactly one defining cell. Running a cell runs everything downstream, in dependency order.
- **On demand.** Editing a cell marks it and its dependents stale. Ctrl+Enter, or the run button, runs that cell and its dependents.
- **Strict Python rules.** A cell cannot define a name another cell defines, or mutate a name defined elsewhere. Identical imports may repeat.
- **One namespace.** A top-level pandas, Polars or Arrow variable is queryable from SQL cells under the same name. A SQL cell's result table is read from Python with `sql("SELECT … FROM name")`.
- **Stale and blocked.** A stale cell keeps its last output, dimmed. When a cell fails, its dependents are marked blocked instead of being run.

## Cell

- **Anatomy.** Header (kind, the name the cell defines, state, run control), editor, inline output preview.
- **Inline output.** A compact preview: about five rows of a table, a small chart, or short text, with a summary line and an Explore link that pins the result to the Explorer.
- **States.** Not run, stale (with the reason), queued, running (with Stop), ok with timing, error, blocked by cell N. Each has a shape as well as a colour.
- **Stale output.** The last output stays visible, dimmed.
- **Errors.** Shown under the editor, collapsed to the last frame. Dependents are marked blocked.
- **Dependencies.** Hovering a cell highlights the cells it feeds and the cells that feed it. No always-on graph lines in v1.
- **Adding cells.** A "+" line between cells on hover, and "/" in an empty cell opens a menu (SQL, Python, Markdown, Chart). A command palette on Cmd+K covers the rest.
- **Keyboard.** Cmd+Enter runs the cell and its dependents, Shift+Enter runs and moves on, Cmd+Shift+Enter runs everything stale.
- **Markdown.** Rendered by default, edited on click.

## Explorer

- **Pinned results.** Tabs that reference tables, not snapshots. They update when upstream cells re-run. A tab whose table was renamed or deleted says so.
- **Table.** Glide Data Grid as a window onto the engine: rows are fetched in pages, and sorting and filtering are pushed down as SQL over the pinned view. Range copy as TSV, and "Copy as SQL" for the current sort and filter.
- **Chart.** A small builder (mark, X, Y, colour, aggregation) that emits a Vega-Lite spec, with aggregations run in DuckDB. "Add to notebook" inserts a Chart cell that reads the same table.
- **Profile.** One row per column: type, distinct count, null share, min / max / mean, and a distribution sparkline.

## Assistant

A chat shell with a mock in v1. The user's message appears, and the reply says agents aren't connected yet. Context chips show what an agent would see: the notebook and the pinned result.

## Visual design

The mockup is `docs/wireframes/main-screen.html`. It has light and dark themes and a Compact / Comfortable density switch.

- **Type.** IBM Plex Sans for the interface, IBM Plex Mono for code and identifiers, Source Serif 4 for prose in Markdown cells.
- **Colour.** Warm stone neutrals. The notebook page is the lightest surface in light mode and the darkest in dark mode; the other columns are a step away from it. One deep green accent marks what is interactive (`#1E6B4B` light, `#6FCF9C` dark).
- **State.** A finished cell is a neutral filled dot. Colour is kept for exceptions: amber for stale, red for error, the accent for running. Each state also has its own shape, so it reads without colour.
- **Cell kind.** A small mono label (`sql`, `python`, `markdown`, `chart`) and a 3px spine on the cell's left edge. The spine also marks related cells on hover.
- **Density.** Compact is 13px interface text, 12px code and 24px table rows. Comfortable is 14px, 13px and 32px. Both ship; the values are tokens.
- **Charts.** One hue per series, thin bars with rounded data ends, a hairline grid, a tooltip on every mark, and the Table view as the table-view twin.
- **Chart palette.** Green, blue, yellow, magenta, violet, orange, aqua, red, assigned in that order. Checked with the dataviz validator on both surfaces: adjacent pairs pass in both themes (worst colour-blind separation 11.9 light, 9.9 dark) and the first three pass the all-pairs check, so scatter-style charts cap at three series. Four light-mode slots sit below 3:1 contrast against the page, which the Table view covers.
  - Light: `#1F9D62`, `#2F7ED8`, `#E3A21A`, `#E07BA6`, `#6B50D8`, `#E8733A`, `#18A7A0`, `#DD4A4A`
  - Dark: `#2FB37A`, `#3D8FE6`, `#CF8F12`, `#DE5A92`, `#9483EC`, `#E2682E`, `#1FA79E`, `#E56263`

## Still open

- Project details: where connections are stored, notebook file name.
- First run: Python pack download, sample project.
- Empty, loading and error states beyond those in the mockup.
