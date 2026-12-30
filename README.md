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

## The Mac app

```sh
pnpm app:build
```

This builds `src-tauri/target/release/bundle/macos/Genapify Analyzer.app`, which carries
everything it needs: the frontend, the Python runtime with the kernel's packages, the
assistant's program and a Node to run it on. Move it to `/Applications` and open it like
any other app. It is not signed with a developer ID or notarized, so another Mac blocks
it until it is allowed in System Settings → Privacy & Security.

Before bundling, `scripts/bundle-resources.mjs` stages those pieces in `sidecar/.bundle`,
which is ignored by git and about 740 MB. It redoes the work only when the kernel, its
requirements, the assistant's build or the Node in use change; `pnpm bundle:resources`
runs it on its own.

`src-tauri/tauri.conf.json` lists the pieces under `bundle.macOS.files`, where the key is
where a piece goes inside the app's `Contents` and the value is the file or folder to take.
A folder's contents are copied into its destination.

## Tests

```sh
pnpm typecheck                                            # frontend types
cd src-tauri && cargo test                                # engine, SQL analysis, graph
PYTHONPATH=sidecar sidecar/.venv/bin/python -m unittest discover -s sidecar/tests
cd src-tauri && cargo test --test smoke                   # engine + kernel + scheduler end to end
pnpm --filter analyzer-agent test                         # the assistant's protocol
pnpm test                                                 # the frontend's stores and the assistant pane
```

The smoke test needs the Python environment and skips itself without one.

## Layout

| Path | What it holds |
|---|---|
| `src/` | React frontend: four resizable columns, cells, Explorer, chart builder |
| `src-tauri/src/` | Rust backend: DuckDB engine, reactive graph and scheduler, kernel supervisor, the assistant |
| `sidecar/` | Python kernel: embedded IPython shell, name analysis, bridge to the engine |
| `agent/` | The assistant: pi's agent loop in a Node process, driven by the backend |
| `docs/` | Tech stack, design decisions, wireframes, the agent plan |

## The assistant

The Assistant panel talks to [pi](https://github.com/earendil-works/pi), which
runs in its own Node process beside the app. The plan is in
`docs/agent-plan.md`.

pi is used as source from a local checkout, so the build needs its path:

```sh
PI_REPO=/path/to/pi pnpm --filter analyzer-agent build
```

`PI_REPO` defaults to `~/Desktop/dev/github-repos/pi`. The build produces
`agent/dist/agent.js`, which the app starts on the first message. Set
`ANALYZER_NODE` to choose the Node binary; the app looks for one of Node 22.19
or newer, and the Assistant panel says so if it cannot find one.

The model and its key are set in the Assistant panel's settings. The key is
kept in the operating system's keychain and never reaches the renderer.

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

- The assistant can read the notebook and the data, and it can add cells, change
  them, run them and build charts. Every operation it wants to do is shown to
  you first, and nothing happens until you say yes.
- Conversations are kept per project and per account, in the app's own folder.
  They are not stored in the project folder.
- Connections: SQLite and DuckDB files are attached from Sources and remembered
  with the project; PostgreSQL is attached for the session. Other databases
  (MySQL, for one) are still attached from a SQL cell with `ATTACH`.
- Outside the Mac app, the Python runtime is found in `sidecar/.venv`; it is not bundled
  or downloaded.
- Large Python frames are copied into the engine when they become SQL-visible.
