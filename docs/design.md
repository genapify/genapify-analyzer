# Design

Decided on 2026-12-23. The tech stack is in `docs/tech-stack.md`. The wireframe is `docs/wireframes/column-layout.html`.

## Layout

Four columns, all resizable. The outer two collapse to an icon rail.

| # | Column | Holds |
|---|---|---|
| 1 | Sources (collapsible) | Project notebooks, data files, database connections, the catalog of tables and views, and a cell outline. |
| 2 | Notebook | SQL, Python and Markdown cells with inline output previews. Open notebooks appear as tabs at the top. |
| 3 | Explorer | One pinned result at a time: full table, chart builder, column profile. Several pinned results stay open as tabs. |
| 4 | Assistant (collapsible) | The conversation, the tools it is running, the writes waiting for approval, and its settings. |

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
- **Active cell.** The cell being worked in has a soft ring, and the outline in Sources marks it. Clicking a cell's surface selects it.
- **Adding cells.** A "+" line between cells on hover, above the first cell as well; the line at the end is always faintly visible. A command palette on Cmd+K covers the rest.
- **Cell menu.** A "⋯" menu in the header: run, run and move on, move up or down, duplicate, rename result, edit chart, copy source, delete.
- **Reordering.** Drag the grip in the header, or Alt+Up and Alt+Down.
- **Undo and redo.** Cmd+Z and Cmd+Shift+Z step through adds, deletes, moves, duplicates, renames and chart changes; typing in one cell is one step. Inside an editor, Cmd+Z undoes typing until the next structural step. A deleted cell comes back not run.
- **Selecting cells.** Shift+click or Shift+arrows pick a range of cells, Cmd+click adds or removes one, and a bar acts on the selection: run, move, duplicate, delete. Each bulk action is one step in the history.
- **Find.** Cmd+F searches the text of every cell. Each editor draws the matches, and Enter or Cmd+G steps through them.
- **Keyboard.** Cmd+Enter runs the cell and its dependents, Shift+Enter runs and moves on, Cmd+Shift+Enter runs everything stale, Cmd+. stops, Cmd+S saves, Cmd+F finds, Cmd+/ lists every shortcut. Escape leaves the editor; the arrows then move between cells, and Enter returns. Up and Down at the first or last line of an editor move to the cell above or below.
- **Markdown.** Rendered by default, edited on click; Cmd+Enter or Escape finishes.
- **Output.** Long text can be expanded and copied. A chevron in the header hides or shows a cell's output.
- **Editing.** Tab indents and Shift+Tab unindents; a completion that is open is taken first. Escape leaves the editor, and Tab then moves focus on.
- **Large notebooks.** Outputs are fetched per cell when they change, a cell re-renders only when its own data changes, and an editor mounts when its cell comes near the viewport.

## Explorer

- **Pinned results.** Tabs that reference tables, not snapshots. They update when upstream cells re-run. A tab whose table was renamed or deleted says so.
- **Table.** Glide Data Grid as a window onto the engine: rows are fetched in pages, and sorting and filtering are pushed down as SQL over the pinned view. A Filter popover holds the filters. A Copy menu copies the selection (fetching pages it has not loaded), copies all rows as TSV or CSV, copies the query behind the current sort and filter as SQL, or exports CSV.
- **Chart.** A small builder (mark, X, Y, aggregation, colour, order, direction, stacked or side by side, title) that emits a Vega-Lite spec, with aggregations run in DuckDB. The draft is kept while you move around, and "Add to notebook" inserts a Chart cell that reads the same table.
- **Profile.** One row per column: type, distinct count, null share, min / max / mean, and a distribution sparkline. A text column's commonest values are bars; clicking one filters the table by it.
- **Column menu.** Right-click a column header to sort, to filter by that column, or to copy its name. Right-click a cell to copy it or its row, or to filter by its value. Column widths are remembered per table.

## Sources

- Five collapsible sections with counts: notebooks, data files, connections, catalog, outline. A search box filters all of them.
- The catalog shows row counts. Every row has a menu: Query adds a SQL cell that reads the table or the data file, Explore pins it, Copy name copies its name.
- A data file the engine can read (CSV, TSV, Parquet, JSON) is a view named after the file, so it is queried and explored without a reader function.
- Connections: "Add connection" attaches a SQLite or DuckDB file under a name and remembers it in the project (`connections.json`). A PostgreSQL string is attached for the session and not saved. The tables of an attached database are in the catalog as `name.schema.table`.
- Notebooks and data files in subfolders are listed by their path inside the project, four levels deep.
- When the column is collapsed, each rail icon reopens it at its section.

## Feedback

- Failures and confirmations appear as toasts above the status bar, and go away by themselves or at a click.
- Closing a notebook, opening another folder or quitting with unsaved changes asks whether to save.
- The status bar shows run progress, and a Python popover with the interpreter's path and a Restart kernel button. When Python is missing, the popover offers to create the environment and install the packages.
- The command palette lists the projects opened before.

## Assistant

The conversation, in the fourth column. It answers in prose, rendered as markdown, and it streams.

- **Context chips.** Above the composer, the things the user pointed at: a cell, a group of cells, a table, a file, the notebook. A chip points at something; the assistant fetches it from the backend when it wants it, so nothing is copied into the conversation.
- **Pointing with @.** Typing @ in the composer lists the cells, tables and files, narrowed as the user types. Picking one attaches its chip. Arrow keys move, Enter takes, Escape puts the list away.
- **Help buttons.** The notebook offers a way to ask about the thing under the pointer: a button in the cell header, a link under an error, a button in the selection bar, and two links under a table. Each attaches a chip, opens the composer and starts the question off. ⇧⌘A does the same for the cell under the pointer.
- **Steering.** While the assistant works, the composer says "Tell the assistant what to do instead". What is sent then goes to the assistant mid-turn; it changes course and says so.
- **Tools.** A card appears while the assistant reads something. A chart it writes is a chart cell like any other: it draws itself from the table, in the same colours, and it follows that table when the cell behind it re-runs.
- **Permission.** Every operation the assistant wants to do is shown before it happens, with what it is about to do. The user allows it or does not. The setting offers three modes: ask for every operation, ask only before changes, or allow everything.
- **Questions.** The assistant can ask the user something and wait. The card offers the answers it suggests, a place to type another, and a way to say nothing.
- **Conversations.** A clock in the header lists what was said in this project, newest first. One click opens an earlier conversation; the most recent is picked up when the app starts. Each can be forgotten, and a new one started.
- **Settings.** The model, the thinking level, the permission mode, the key (which lives in the operating system's keychain), and a switch for each tool the assistant may use in this project.
- **Failures.** A provider failure is named for what it was: the key, the rate limit, the credit, the provider being busy, the network.

The assistant runs in its own process. If it stops, the pane says so and the notebook carries on.

## Visual design

The mockup is `docs/wireframes/main-screen.html`. It has light and dark themes and a Compact / Comfortable density switch.

- **Type.** IBM Plex Sans for the interface, IBM Plex Mono for code and identifiers, Source Serif 4 for prose in Markdown cells.
- **Colour.** Warm stone neutrals. The notebook page is the lightest surface in light mode and the darkest in dark mode; the other columns are a step away from it. One deep green accent marks what is interactive (`#1E6B4B` light, `#6FCF9C` dark).
- **State.** A finished cell is a neutral filled dot. Colour is kept for exceptions: amber for stale, red for error, the accent for running. Each state also has its own shape, so it reads without colour.
- **Cell kind.** A small mono label (`sql`, `python`, `markdown`, `chart`) and a 3px spine on the cell's left edge. The spine also marks related cells on hover.
- **Window.** The title is the notebook, the project, and a mark when there are unsaved changes. On macOS the title bar is drawn over the app's own top bar, which is then the window's drag area.
- **Density.** One density: 13px interface text, 12px code and 24px table rows. The values are tokens. A Compact / Comfortable switch was tried and removed; the mockup still shows it.
- **Charts.** One hue per series, thin bars with rounded data ends, a hairline grid, a tooltip on every mark, and the Table view as the table-view twin.
- **Chart palette.** Green, blue, yellow, magenta, violet, orange, aqua, red, assigned in that order. Checked with the dataviz validator on both surfaces: adjacent pairs pass in both themes (worst colour-blind separation 11.9 light, 9.9 dark) and the first three pass the all-pairs check, so scatter-style charts cap at three series. Four light-mode slots sit below 3:1 contrast against the page, which the Table view covers.
  - Light: `#1F9D62`, `#2F7ED8`, `#E3A21A`, `#E07BA6`, `#6B50D8`, `#E8733A`, `#18A7A0`, `#DD4A4A`
  - Dark: `#2FB37A`, `#3D8FE6`, `#CF8F12`, `#DE5A92`, `#9483EC`, `#E2682E`, `#1FA79E`, `#E56263`

## Still open

- Project details: where connections are stored, notebook file name.
- First run: Python pack download, sample project.
- Empty, loading and error states beyond those in the mockup.
