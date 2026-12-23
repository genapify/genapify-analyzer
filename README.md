# Analyzer

A desktop notebook app for data analysis. SQL and Python cells share one DuckDB
engine; cells form a graph, so running one runs everything that depends on it.

The design decisions are in `docs/tech-stack.md` and `docs/design.md`.

## Requirements

- Node 22 or newer, and pnpm
- Rust (stable) with the Xcode command line tools on macOS
- [uv](https://docs.astral.sh/uv/) for the Python environment

## Run it

```sh
pnpm install
uv venv --python 3.12 sidecar/.venv
uv pip install --python sidecar/.venv/bin/python -r sidecar/requirements.txt
pnpm app
```

`pnpm app` starts the frontend dev server and the app. On first launch it creates
a sample project with a notebook and a Parquet file, so there is something to run.

Without the Python environment the app still works for SQL cells, and the status
bar says that Python is not available. Its menu there offers to create the
environment and install the packages. To use another interpreter, set
`ANALYZER_PYTHON`.

## Tests

```sh
pnpm typecheck                                            # frontend types
cd src-tauri && cargo test                                # engine, SQL analysis, graph
PYTHONPATH=sidecar sidecar/.venv/bin/python -m unittest discover -s sidecar/tests
cd src-tauri && cargo test --test smoke                   # engine + kernel + scheduler end to end
```

The smoke test needs the Python environment and skips itself without one.

## Layout

| Path | What it holds |
|---|---|
| `src/` | React frontend: four resizable columns, cells, Explorer, chart builder |
| `src-tauri/src/` | Rust backend: DuckDB engine, reactive graph and scheduler, kernel supervisor |
| `sidecar/` | Python kernel: embedded IPython shell, name analysis, bridge to the engine |
| `docs/` | Tech stack, design decisions, wireframes |

## Dev probe

With `VITE_ANALYZER_PROBE=1 pnpm app`, the app runs a scripted walk through
itself on load and prints what it finds as `[ui]` lines in the terminal. It covers
running, the Explorer, editing, chart and data refresh, the keyboard, the command
palette, find, shortcuts, multi-select, toasts, undo, reordering, copy, the table
menus, chart order and direction, Sources, data files, the connection form,
closing with unsaved changes, stopping a run, and the layout. It is not part of a production build. Set
`VITE_ANALYZER_PROBE_STEPS` to a comma-separated list of step names to run only
those.

## Not done yet

- Content Security Policy is off. Turn it on before shipping.
- Connections: SQLite and DuckDB files are attached from Sources and remembered
  with the project; PostgreSQL is attached for the session. Other databases
  (MySQL, for one) are still attached from a SQL cell with `ATTACH`.
- The Python runtime is found in `sidecar/.venv`; it is not bundled or downloaded yet.
- Large Python frames are copied into the engine when they become SQL-visible.
