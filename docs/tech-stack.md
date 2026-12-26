# Tech stack

Decided on 2026-12-23. The requirements live in `docs/prompts.md`.

## Requirements that shaped the stack

- Cross-platform desktop app. macOS and Windows are assumed first-class, Linux best-effort (not yet confirmed).
- Four-column layout; every column resizable horizontally; the outer sidebars collapsible.
- Notebook for data analysis, with SQL and Python cells, both first-class.
- Data comes from local files (CSV, Parquet, Excel, JSON) and databases (Postgres, MySQL, SQLite).
- AI assistant: UI only in v1, agents later.

## Decisions

| Layer | Choice | Why |
|---|---|---|
| Shell | Tauri 2 | Small, light desktop shell with a Rust backend and the system WebView. |
| Backend | Rust: DuckDB (bundled) + Arrow, tokio, Tauri commands and channels | One data engine; Arrow IPC goes straight to the UI. |
| Frontend | React + TypeScript + Vite | Deepest ecosystem for the editor, grid and chart widgets. |
| State | Zustand, TanStack Query | |
| Styling | Tailwind + Radix primitives | Final system is settled in the design round. |
| Layout | react-resizable-panels | Horizontal group, collapsible outer panels, persisted sizes. |
| Editor | CodeMirror 6 | Lean, made for embedding in cells. |
| Grid | Glide Data Grid | Canvas-rendered, MIT; range selection and copy built in. |
| Charts | Vega-Lite + vega-embed; Plotly lazy-loaded for Python outputs | A spec is a reproducible artifact. |
| Outputs | Small React renderer registry (text/ANSI, images, sandboxed HTML, markdown, KaTeX, Vega, Plotly) | The MIME set is finite; avoids Lumino. |
| Python | Sidecar process: relocatable CPython, uv-managed environment, embedded IPython `InteractiveShell` | |
| Data transport | Arrow IPC, not JSON | Keeps large tables fast. |
| Storage | Custom JSON notebook file; SQLite for app state; OS keychain for secrets | |
| Agents | pi's agent loop, in a Node sidecar | The loop is pi's; the tools are the backend's. |
| Execution | Reactive graph (marimo-style), run on demand | See below. |

Repository layout: `src-tauri/` (Rust backend), `src/` (React frontend), `sidecar/` (Python kernel), `agent/` (the pi sidecar).

## Architecture

- **One engine, one catalog.** DuckDB runs in the Rust backend. Files, database tables, SQL cell results and Python DataFrames all appear as tables or views in the same instance, so a single SQL statement can join a Parquet file, a Postgres table and a Python frame.
- **SQL cells** execute in the backend and never touch the Python process. Results are sent to the UI as Arrow IPC.
- **Python cells** execute in the sidecar. It talks to the backend over a framed stdio protocol (JSON control messages, binary blobs) and a local socket for bulk data. A built-in `sql("…")` helper returns a Polars or pandas frame; frames sent back the same way are registered as views for SQL cells.
- **Reactive graph.** Every name (a table or a Python variable) has exactly one defining cell. Python def/use analysis runs in the sidecar with `ast`; SQL lineage runs in the backend with `sqlparser-rs`, for SQL cells and for `sql("…")` strings inside Python cells. The backend owns the graph and schedules runs across the engine and the sidecar. Editing a cell marks it and its dependents stale; running a cell runs its dependents in dependency order.
- **Databases** plug in through DuckDB's scanner extensions (Postgres, MySQL, SQLite), bundled with the app rather than downloaded at runtime.
- **Python runtime** is delivered as a versioned, platform-specific pack downloaded on first launch into the app's data directory. The app is usable for SQL before Python arrives, and a broken Python environment does not take SQL down.
- **Not a Jupyter kernel.** The sidecar embeds IPython's `InteractiveShell` instead of speaking the Jupyter protocol. If ipywidgets or other-language kernels are ever needed, its core can be swapped for `ipykernel` + `jupyter_client` without changing the backend protocol.
- **Agents later.** Every notebook mutation (add, edit, delete, run cell) goes through one command layer that both the UI and a future agent call. API keys get a home in the keychain from the start.

## Open for the design round

- Visual design system. Decisions so far are in `docs/design.md`.
