# Agent plan

How the Assistant pane becomes a real agent that can help a user analyse, explore
and visualise the data in a project.

Written on 2026-12-26 against `feat/agent-building-2026-12-26` (branched from
`feat/initial-app` at `c2b459e`). Revised after the placement, approval, provider
and web-access decisions, and after reading the pi source in
`/Users/hwx/Desktop/dev/github-repos/pi`.

**The agent is pi**, from the local checkout at
`/Users/hwx/Desktop/dev/github-repos/pi` (version 0.82.1, branch `main`,
commit `04b15259b2`). We use its agent runtime, model layer and session
machinery; we do not reimplement any of it.

---

## 1. What the app is today

A Tauri 2 desktop notebook app for data analysis.

- **Frontend** (`src/`, React 19 + Vite + Zustand): four resizable columns —
  Sources, Notebook, Explorer, Assistant. CodeMirror cells, Glide Data Grid,
  Vega-Lite charts, a command palette, a scripted dev probe.
- **Backend** (`src-tauri/`, Rust): one in-memory DuckDB holding every table,
  file view and Python frame; a reactive cell graph with a scheduler; the
  notebook document, its undo history and the project store.
- **Sidecar** (`sidecar/`, Python): an embedded IPython `InteractiveShell` that
  analyses Python cells with `ast`, registers DataFrames as DuckDB tables, and
  talks to the engine over a framed loopback socket.

What the agent has to work with:

| Capability | Where it lives today |
|---|---|
| Mutate the notebook | `src-tauri/src/commands.rs` — every mutation is a `#[tauri::command]` with a `pub` in-process twin (`add_cell`, `set_source`, `delete_cells`, `move_cell`, `set_name`, `set_chart`, `step_history`) |
| Undo/redo | `src-tauri/src/history.rs` — snapshot-based; every mutating command records a `Doc` snapshot, so anything routed through `commands.rs` is undoable |
| Run cells | `src-tauri/src/runner.rs` — a spawned task runs cells in graph order; results arrive on the `notebook://updated` event |
| Read data | `catalog`, `table_info`, `table_columns`, `table_profile`, `table_fetch` (Arrow IPC), `chart_data` |
| Query arbitrary SQL | **not exposed** — `Engine::query` is `pub` (`src-tauri/src/engine.rs:174`) but there is no command for it |
| Store a secret | **nothing exists** — no keychain crate, no HTTP client, no SQLite in the backend |
| Frontend funnel for mutations | `useApp.act` (`src/store/app.ts:243`) — applies the returned `NotebookView` and toasts errors. `src/lib/actions.ts` is a convenience module, not a choke point: `setSource` and `setName` bypass it |
| The Assistant pane today | `src/components/AssistantPane.tsx` — 79 lines, local state, echoes "Agents are not connected yet", two context chips (notebook, pinned table) |

The claim in `docs/tech-stack.md:44` — *"Every notebook mutation goes through one
command layer that both the UI and a future agent call"* — is **true in Rust and
loose in TypeScript**. The Rust `commands.rs` layer is the real choke point;
the frontend has no equivalent abstraction.

**Consequence for the agent:** the agent must not invent its own mutation path.
Every write goes through the existing `commands.rs` functions, so the UI
updates, the history records it, and ⌘Z undoes it.

---

## 2. Goal, non-goals, and the decisions taken

**Goal.** A user can point at a project and ask questions in plain language;
the agent inspects the notebook, the catalog and the files, runs analysis,
writes cells, and builds charts — with the user always able to see what it did
and undo it.

**The agent's role is to help the user do their job, not to do the job.** It is
a colleague in the right sidebar: it reads what the user is looking at, it
explains, it proposes, it asks before it acts, and it hands back control. It
does not take over the notebook, it does not narrate its reasoning in the
notebook, and it never leaves work half-finished without saying so.

**In scope**

- Chat with a real model, streamed, in the Assistant pane.
- Read the notebook, the catalog, the project files, and the data itself.
- Write cells (SQL, Python, Markdown, Chart), run them, rename results.
- Build charts through the existing `ChartSpec` model.
- A settings area for choosing the provider and model and storing the API key.
- Ask before every write.
- Help buttons in the notebook that hand the current cell, error, selection or
  table to the assistant and get the user typing (§9).
- The notebook and the agent running in parallel, neither able to break the
  other (§6.4).

**Non-goals for the first release**

- Editing files outside the project folder.
- Fetching the web. (Decided: not for now.)
- Replacing the user as the analyst. The agent proposes and executes; it does
  not silently rewrite a notebook.
- MCP servers, pi extensions, or the pi coding-agent tool suite.

**Decisions taken (2026-12-26)**

| Decision | Choice |
|---|---|
| Placement | A **Node sidecar** beside the app. A broken pi must not affect the notebook app. |
| Tools | Implemented in **Rust**, in `commands.rs`. pi drives the conversation; Rust does the work. |
| Approvals | The user is asked before **every** write. |
| Providers | Configurable through a **settings area** — provider, model, API key. Anthropic first; the catalog is extensible. |
| Web access | Not for now. The renderer makes no outbound requests at all. |

---

## 3. What pi gives us

From the local checkout (`/Users/hwx/Desktop/dev/github-repos/pi`).

### 3.1 The packages

| Package | Path | What we use it for |
|---|---|---|
| `@earendil-works/pi-agent-core` | `packages/agent` | `AgentHarness` — the agent runtime, tool execution, event streaming, compaction |
| `@earendil-works/pi-ai` | `packages/ai` | models, providers, auth, streaming, the model catalog |
| `@earendil-works/pi-coding-agent` | `packages/coding-agent` | not used directly; it is the CLI that sits on top of the same core |
| `@earendil-works/pi-server` | `packages/server` | read as the reference for our supervisor's lifecycle (experimental, "may change without notice") |
| `@earendil-works/pi-storage-sqlite-node` | `packages/storage/sqlite-node` | optional, for session persistence |

### 3.2 `AgentHarness` — the embedding surface

`packages/agent/src/harness/agent-harness.ts:171`. This is pi's library-level
embedding API: the agent runtime without the coding agent's machinery.

```ts
const harness = new AgentHarness({
  session,                    // pi session (messages, tree, persistence)
  models,                     // pi-ai Models
  model,                      // the chosen Model
  tools,                      // our tools, nothing else
  systemPrompt,               // our prompt
  toolContext,                // per-turn context, handed to every tool
  thinkingLevel: "medium",
  activeToolNames,            // per-session tool allowlist
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
});

harness.subscribe((event) => { /* message_update, tool_call, tool_result, … */ });
await harness.prompt("What is in the sales data?");
```

Methods we need: `prompt`, `steer`, `followUp`, `nextTurn`, `abort`,
`waitForIdle`, `subscribe`, `setModel`, `setThinkingLevel`, `setTools`,
`setActiveTools`, `compact`, `navigateTree`, `appendMessage`.

Hooks we need: `before_provider_request`, `context` (inject context into the
transcript), **`tool_call` (can block a tool with a reason — the hook maps onto
pi's `beforeToolCall`)**, `tool_result`, `session_before_compact`.

### 3.3 Tools

`AgentHarnessTool` (`packages/agent/src/harness/types.ts:99`) is pi's
`AgentTool` with a different `execute` signature:

```ts
type AgentHarnessTool<TContext, TParameters extends TSchema, TDetails> =
  Omit<AgentTool<TParameters, TDetails>, "execute"> & {
    execute(
      toolCallId: string,
      params: Static<TParameters>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      context: TContext,          // the toolContext, resolved per turn
    ): Promise<AgentToolResult<TDetails>>;
  };
```

Two consequences:

- **Parameters are typebox schemas** (`TSchema`), not the `pi-schema` builders
  the newer published packages use. Typebox 1.1.38 is already pi's dependency.
- **The tool context is a first-class parameter.** Our "context" concept —
  the notebook, the pinned table, the active cell — is exactly what
  `toolContext` is for.

### 3.4 Where the tool catalog lives

Rust owns the catalog: name, description, JSON Schema, the approval flag, and
the implementation. At startup Rust sends the catalog to the sidecar, which
wraps each entry as a pi tool whose `execute` forwards the call to Rust and
awaits the result.

The JSON Schema → typebox conversion uses typebox's `Unsafe`
(`typebox.d.mts:72` exports `Unsafe`, `TUnsafe`, `IsUnsafe`), which accepts an
arbitrary JSON Schema as-is. Rust still validates every argument against its
own schema, so the model cannot slip past the limits.

One catalog, one place to change it, and the model can never invent a tool:
an unknown name is refused by Rust before anything runs.

### 3.5 What pi does *not* give us

**pi has no permission system.** Its own README says so:

> Pi does not include a built-in permission system for restricting filesystem,
> process, network, or credential access. By default, it runs with the
> permissions of the user and process that launched it.

`packages/coding-agent/docs/containerization.md` offers three ways around that
(Gondolin micro-VM, Docker, OpenShell). We do not need them, and §6 explains
why: **our agent has no ambient tools at all.** The sidecar runs with pi's
built-in tools switched off and exposes only the Rust-backed catalog, so
there is no `bash`, no `read`, no `write` for the model to reach for. The
capability boundary is the tool catalog, not an OS boundary — which is
stronger than a container, because it is enforced in code we own.

### 3.6 The alternatives we did not take

| Option | Why not |
|---|---|
| `pi --mode rpc` | Built around the coding agent. Its RPC protocol is well specified and its events are exactly what we want, but it starts with the coding agent's tools (`read`, `bash`, `edit`, `write`) unless `--no-builtin-tools` is passed, and its extension-UI channel is not a general request/response channel for our approval gate. |
| `createAgentSession()` from pi-coding-agent | Heavier than needed: it brings the coding agent's resource loader, extension discovery, project trust and file tools. Its `noTools: "all"` works, but `AgentHarness` is the same runtime without the baggage. |
| The `pi-server` package | Experimental, and built around RPC instances of the coding agent. We read its supervisor for the lifecycle semantics and write our own. |
| Running the agent in the WebView | Rejected: it puts the API key in the renderer and makes the renderer talk to the internet. |

---

## 4. Architecture

### 4.1 The shape

```
┌──────────────────────── Tauri app ────────────────────────┐
│                                                          │
│  WebView (React)                                         │
│    AssistantPane ──► agent_* commands                     │
│         │                     ▲                           │
│         │ agent://* events    │                           │
│         ▼                     │                           │
│  Rust backend (src-tauri/src/agent.rs)                   │
│    · the tool catalog (schemas + implementations)       │
│    · the approval gate                                     │
│    · the notebook mutations (via commands.rs)              │
│    · the DuckDB engine                                     │
│    · the supervisor: spawn, watchdog, restart              │
│         │                                                 │
│         │  local pipe, newline-delimited JSON             │
│         ▼                                                 │
│  Node sidecar (agent/)                                    │
│    · pi AgentHarness (from the local checkout)            │
│    · pi-ai: models, providers, streaming                  │
│    · forwards tool calls to Rust, returns the results     │
│    · talks to api.anthropic.com (and other providers)     │
│                                                          │
│  Python sidecar (sidecar/)  — unchanged                   │
└──────────────────────────────────────────────────────────┘
```

**The division is: pi drives the conversation, Rust does the work.**

The sidecar holds no business logic. It runs pi's loop, holds the API key in
memory, and does nothing but forward tool calls to Rust and hand back the
results. Every tool's schema *and* implementation live in Rust, so the DuckDB
engine is never proxied through JavaScript, and the notebook is only ever
mutated through `commands.rs`.

Two large consequences:

1. **The renderer never talks to the network.** The WebView reaches only the
   Tauri IPC channel. The API key never enters JavaScript, the CSP needs no
   `connect-src` for a model provider, and the privacy story is simple: the
   renderer cannot see the key and cannot make an outbound request.
2. **The API key lives in the sidecar's memory.** It is read from the OS
   keychain by Rust and handed over the local pipe per turn.

### 4.2 The sidecar protocol

The Python sidecar's protocol is the model to copy: newline-delimited JSON on
stdin/stdout, with the process's real stdout hijacked so a stray print cannot
corrupt the stream (`sidecar/analyzer_kernel/__main__.py:20-30` keeps a private
copy of fd 1 and redirects fd 1 to stderr). In Node the equivalent is
replacing `process.stdout.write` with a redirect to stderr, and splitting the
protocol stream on newlines as chunks arrive. pi's RPC mode makes the same
point in its docs: *"Split records on `\n` only."*

**Rust → sidecar**

| Message | Payload | Meaning |
|---|---|---|
| `configure` | `{ provider, model, apiKey, thinkingLevel }` | set up the model for the next turn |
| `catalog` | `{ tools: [...] }` | the tool catalog from Rust |
| `prompt` | `{ requestId, text, context }` | a user turn; `context` is the assembled state block |
| `tool_result` | `{ requestId, callId, ok, content, error }` | the result of a tool Rust executed |
| `steer` | `{ text }` | the user interrupts with a correction |
| `abort` | — | stop the current turn |
| `reset` | — | clear the conversation |

**Sidecar → Rust**

| Message | Payload | Meaning |
|---|---|---|
| `ready` | `{ version, providers, models }` | handshake, plus the model catalog for the settings UI |
| `delta` | `{ requestId, text }` | a chunk of assistant text |
| `tool_call` | `{ requestId, callId, name, arguments }` | the model wants a tool; Rust decides what happens next |
| `done` | `{ requestId }` | the turn ended |
| `error` | `{ requestId, message }` | provider or protocol failure |

The sidecar never sees an approval. Rust decides, waits for the user, and
sends one answer back, so the conversation carries no half-finished turns.

**Rust → frontend** (Tauri events)

`agent://delta`, `agent://tool` (call started / finished / failed),
`agent://approval` (a write is waiting for the user), `agent://done`,
`agent://error`, `agent://status` (the sidecar's health), `agent://models` (the
catalog for the settings UI).

**Frontend → Rust** (Tauri commands)

`agent_prompt(text)`, `agent_approve(callId, approved)`, `agent_abort()`,
`agent_steer(text)`, `agent_reset()`, `agent_status()`,
`agent_settings_get()`, `agent_settings_set({ provider, model, thinkingLevel })`,
`agent_key_set(provider, key)`, `agent_key_delete(provider)`.

**Flow of one write**

1. The model calls `add_cell`. The sidecar sends `tool_call`.
2. Rust looks the tool up in its catalog. It is a write, so Rust emits
   `agent://approval` to the frontend and waits on a `oneshot` for the decision.
3. The user accepts. Rust calls `commands::add_cell` — the same function the
   UI calls — which records the history entry and returns the new
   `NotebookView`. Rust emits `notebook://updated`, so the notebook updates and
   the cell appears.
4. Rust sends `tool_result` back to the sidecar, which hands it to the model
   and the loop continues.

### 4.3 Building against the local pi checkout

The pi repo is an npm workspace with no `dist/` built yet, and its **model
catalog is generated rather than committed** (`packages/ai/src/providers/data/`
is gitignored; `packages/ai`'s `build` runs `generate-models`, which fetches
the live provider catalogs).

We consume pi's **source**, bundled by esbuild with path aliases:

| Specifier | Resolves to |
|---|---|
| `@earendil-works/pi-agent-core` | `<pi-repo>/packages/agent/src/index.ts` |
| `@earendil-works/pi-ai` | `<pi-repo>/packages/ai/src/index.ts` |
| `@earendil-works/pi-ai/api/*` | `<pi-repo>/packages/ai/src/api/*` |
| `@earendil-works/pi-ai/providers/*` | `<pi-repo>/packages/ai/src/providers/*` |

The pi repo's relative imports carry explicit `.ts` extensions, which esbuild
resolves directly, and its barrels are deliberately lean —
`packages/ai/src/index.ts` says so in a comment: *"Core only, side-effect free:
no generated catalogs, no provider factories, no api-registry, no OAuth
implementations, no compat."*

**We do not need pi's generated catalog, and we do not install anything in the
pi checkout.** Two facts make that possible, both verified in the source:

- The Anthropic API implementation
  (`packages/ai/src/api/anthropic-messages.ts`) imports only
  `@anthropic-ai/sdk` and pi's own helpers — **not** the generated model list.
- `createProvider` is exported from `packages/ai/src/models.ts`
  (`packages/ai/src/models.ts:556`), and `Provider` takes `models` as a plain
  array.

So the sidecar builds the provider itself:

```ts
const provider = createProvider({
  id: "anthropic",
  name: "Anthropic",
  baseUrl: "https://api.anthropic.com",
  auth: { apiKey: () => ({ auth: { apiKey: keyFromRust }, source: "analyzer keychain" }) },
  models: ANALYZER_MODELS,        // the app's own list
  api: anthropicMessagesApi(),
});
```

**The app owns its model list.** That is better than borrowing pi's: the list
does not change under us when pi regenerates its catalog, the model picker
shows exactly what the app supports, and no build step needs the network. It
is a short table of the Claude models with each one's id, context window and
output limit.

**The key never touches `process.env`.** pi-ai resolves a provider's key from
a credential store or from the environment
(`packages/ai/src/providers/anthropic.ts:44`), and the harness's stream options
have no `env` field to pass one through — so the sidecar supplies its own
auth resolver, as above, holding the key Rust handed over for this turn in
memory. The environment the sidecar inherits stays clean, which is what makes
the isolation test in §11 a plain assertion.

The pi repo path is a setting (`PI_REPO` in the environment, or a field in the
app settings), so a build machine without the checkout fails with a clear
message rather than silently running different code.

**The dependencies we install are pi's runtime dependencies**, not pi itself:
`typebox`, `@anthropic-ai/sdk`, and whatever else the bundled modules import
(esbuild reports anything missing, one at a time). The heavy provider SDKs —
the AWS Bedrock client, Google GenAI, the OpenAI and Mistral SDKs — are not
pulled in, because the barrel does not import the provider factories.

This is the first thing to validate, because everything else depends on it.

### 4.4 The Node runtime

pi requires **Node ≥ 22.19** (`packages/agent/package.json`). The app ships no
Node today.

The Python runtime is specified in `docs/tech-stack.md:42` as "a versioned,
platform-specific pack downloaded on first launch into the app's data
directory", and the app works without it (SQL only, with a clear message).
**The Node runtime follows the same pattern**: a versioned pack downloaded on
first launch, with the app fully usable without it — the Assistant pane
explains that Node is missing and offers to fetch it.

The alternative — bundling Node in the Tauri bundle — avoids the download step
but adds ~60 MB per platform to every installer and contradicts the small-shell
goal the stack was chosen for.

Detection order mirrors the Python one (`ANALYZER_PYTHON` → venv → system):
`ANALYZER_NODE` → downloaded pack → system Node.

The sidecar's own code ships as a resource: a new `agent/` package in
`pnpm-workspace.yaml`, built to one file, placed in the Tauri bundle's
resources.

---

## 5. The agent's tools

The tool set is the product. Two tiers.

### Tier 1 — read only, no approval

| Tool | Arguments | Returns |
|---|---|---|
| `list_context` | — | notebook name, cells (index, kind, name, state, first lines), pinned table, catalog summary, project files, connections |
| `describe_table` | `name` | columns, types, row count |
| `profile_table` | `name` | per column: distinct, nulls, min/max/avg, distribution bins, top values |
| `preview_table` | `name`, `limit` | the first N rows as a markdown table |
| `query` | `sql`, `limit` | the result of a read-only SQL statement as a markdown table plus the row count |
| `read_cell` | `id` | a cell's source, kind, state and a summary of its output |
| `list_files` | — | project files with size and kind |
| `read_file` | `path`, `maxBytes` | the contents of a text file inside the project |

`describe_table`, `profile_table` and `preview_table` map onto commands that
already exist (`table_info`, `table_profile`, `table_fetch`). `query` is new
(Phase 2).

### Tier 2 — mutating

| Tool | Arguments | Effect |
|---|---|---|
| `add_cell` | `kind`, `source`, `after` | adds a SQL / Python / Markdown / Chart cell |
| `update_cell` | `id`, `source` | replaces a cell's source |
| `delete_cell` | `id` | deletes a cell |
| `rename_cell` | `id`, `name` | renames a SQL cell's result |
| `run_cells` | `ids` | runs cells and their dependents, and waits for the result |
| `set_chart` | `id`, `spec` | writes a `ChartSpec` onto a chart cell |
| `add_chart` | the chart, plus `after` | adds a chart cell with its chart already in it, so one undo takes it away again |
| `write_file` | `path`, `contents` | exports a result to a file in the project |

The read tools are `list_context`, `describe_table`, `profile_table`,
`preview_table`, `query`, `read_cell`, `list_files`, `read_file`,
`list_notebooks` and `ask_user`. Nineteen in all.

`ask_user` is not an operation on the app: it puts a question to the user and
waits for the answer, whatever the permission mode says.

The assistant's reads of the engine wait two seconds for it and are stopped
after fifteen. Neither the notebook nor the turn waits on the other, and
stopping the assistant's read cannot stop the notebook's query: the engine
knows whose read is on the connection. `query` takes only `SELECT` and `WITH`, one statement at a time, capped
at 200 rows, and stopped after ten seconds.

Every one of these routes through the existing `commands.rs` functions, so the
notebook snapshot comes back, the UI updates, the history records the change,
and one agent action is one ⌘Z step.

### Safety rules

1. **`query` is read-only, enforced in Rust.** The statement is parsed with
   `sqlparser` (already a dependency, `src-tauri/src/sql.rs:38`); only `SELECT`
   and `WITH` are allowed. It is wrapped in a `LIMIT`, capped at a few hundred
   rows and a few hundred kilobytes, and run under a deadline that calls
   `engine.interrupt()` (`src-tauri/src/engine.rs:166`) when it expires.
   The agent cannot drop a table, and cannot hang the app.
2. **Writes are what the user approves.** See §7.
3. **The agent only touches the open project.** `read_file` and `write_file`
   resolve paths against the project root and refuse to escape it.
4. **The model never sees the filesystem or the key.** Every path comes from a
   tool result; the key never leaves the sidecar and Rust.

---

## 6. Isolation: a broken pi must not affect the app

This is a requirement, not a nice-to-have, so it gets its own design.

### 6.1 The layers

| Layer | Mechanism | What it stops |
|---|---|---|
| **Process** | The agent is a separate OS process, spawned and supervised by Rust | A segfault, an unhandled rejection or an infinite loop in pi cannot take down the app |
| **Capability** | The sidecar's tool set is exactly the Rust-backed catalog — no `bash`, no `read`, no `write`, no `edit` | The model has no ambient access to the filesystem, the shell or the network, whatever pi's own defaults are |
| **Time** | Every sidecar interaction is behind a timeout; the supervisor kills a sidecar that misses its heartbeat | A hung agent cannot wedge the UI or the Rust event loop |
| **Data** | The sidecar never receives the engine's data socket address (`AppState.data_addr`) and holds no DuckDB handle | A compromised sidecar cannot read the user's data directly; it can only ask Rust for what a tool returns |
| **Secrets** | The child process gets a scrubbed environment; the API key is passed per turn and dropped after | The key is not in the process environment, and not in the renderer |
| **UX** | The notebook is fully usable with the agent dead | A broken agent degrades to "no assistant", never to "broken app" |

The capability layer is the important one. pi's own warning is that it "runs
with the permissions of the user and process that launched it" and that
containerization is the way to bound that. We do not need a container because
we never give pi the tools that would use those permissions. `read`, `bash`,
`write`, `edit`, `grep`, `find` and `ls` are the coding agent's tools
(`packages/coding-agent/docs/usage.md`); none of them are in our catalog, and
the sidecar is started with no built-in tools.

### 6.2 The supervisor

`src-tauri/src/agent.rs` owns the sidecar's lifecycle. pi's own
`ServerSupervisor` (`packages/server/src/supervisor.ts`) is the reference; we
copy its semantics:

- **Status**: `stopped → starting → online → stopping → stopped`, plus
  `error`. `agent_status()` reports it, and the pane shows it.
- **`handleUnexpectedRpcExit` equivalent**: when the child exits without being
  asked to, Rust marks it `error`, clears the pending calls, fails every
  in-flight tool call with "the agent stopped", and tells the frontend. It does
  **not** retry automatically in a loop — the user asks for a restart, so a
  crash loop cannot spin the CPU.
- **`recoverAfterRestart` equivalent**: on app start, anything recorded as
  running is marked `stopped`.
- **Watchdog**: the sidecar sends a heartbeat; if it misses for N seconds, Rust
  kills it and marks it `error`. A sidecar that hangs mid-turn is caught by
  the turn timeout as well as the heartbeat.
- **Bounded resources**: the child is spawned with a scrubbed environment, its
  own process group (so a kill takes its children with it), and — on Unix —
  `RLIMIT_CPU` and `RLIMIT_AS` caps.
- **Clean shutdown**: the sidecar is killed when the app exits, and the Rust
  `CloseRequested` handler waits briefly for it.

### 6.3 What the user sees

The Assistant pane has three states beyond normal: **starting**, **stopped**
(with a "Start the agent" button), and **failed** (with the error and a
"Restart" button). None of them affect the notebook.

### 6.4 Two parallel lifecycles

The notebook and the agent are peers. Neither waits on the other, and neither
can break the other.

| | Notebook run | Agent turn |
|---|---|---|
| Owned by | Rust `Workspace.running` | Rust, per request id |
| Started by | the user | the user |
| Shares | the engine's `Mutex<Connection>` | the engine's `Mutex<Connection>` |
| Blocks | undo, kernel restart, notebook switching | nothing in the notebook |
| When it fails | cells go to error or blocked; the notebook keeps working | the turn is marked interrupted; the notebook is untouched |

The rules that keep them parallel:

1. **The agent never holds the notebook's locks.** Its tool calls call the same
   `commands.rs` functions the UI does, taking the same locks briefly and
   releasing them. The agent is a caller of the notebook, never a holder of it.
2. **The engine mutex is the only shared resource, and it is the one that can
   make them interfere.** A SQL cell run holds `Mutex<Connection>` for the
   duration of its query. So the agent's `query` tool waits for that lock with
   a short deadline (about two seconds) and, if the notebook is still running,
   returns a tool result that says so — *"the notebook is running a cell; try
   again when it finishes"* — rather than stalling the turn or queueing behind
   a long query. Agent queries also get a tighter timeout than the UI's own,
   so an agent query can never freeze the table views.
3. **Agent writes are refused, not queued, while the notebook is running.** A
   write during a run would race the runner's catalog bookkeeping. The tool
   returns the same "a run is in progress" the rest of the app reports.
4. **Nothing in the notebook's render path awaits the agent.** The ask
   affordances (§9) are fire-and-forget: they attach a chip and focus the
   sidebar. The agent's events arrive as Tauri events, off the render path.
5. **Both can be live at once.** The user keeps editing cells while the agent
   thinks; the answer arrives in the sidebar when it arrives, and the cells the
   user typed meanwhile are part of the context the agent sees next.
6. **The failure domains do not overlap.** The agent's process dies → the
   sidebar says "the assistant stopped" and offers a restart; the notebook, its
   cells, its undo history and the engine are untouched. The notebook fails →
   the agent's transcript is on disk, so the conversation survives it.
7. **The agent is not allowed to make the notebook wait on it either.** The
   approval gate (§7) is a Rust `oneshot` with a deadline: if the user never
   answers, the tool returns "no answer; nothing was changed" and the turn
   continues. An unanswered approval never wedges the agent.

---

## 7. Approvals, and how the agent edits the notebook

### The permission loop

Because the tools are Rust-side, the gate is one place: Rust receives a
`tool_call`, asks whether the user has to permit it, and if they do, emits
`agent://approval` to the frontend and awaits a decision on a `oneshot`.

**Every operation is permitted by the user.** That is the default and the
starting point: nothing the assistant does happens until the user says yes —
not a write, and not a read either. The permission mode is a setting with
three values, so the user can relax it when they want to:

| Mode | What needs a click |
|---|---|
| `ask-all` — the default | every operation, reading as well as writing |
| `ask-writes` | only the operations that change something |
| `allow` | nothing; the assistant works on its own, and undo still works |

The Assistant pane renders a card: the tool, and **what it is about to do** —
the cell it will add, the text before and after it will change, the chart it
will put down. The user accepts or rejects; the frontend calls
`agent_approve(callId, approved)`.

If the user rejects, Rust returns a tool result with `ok: false` and the
reason. The sidecar turns that into a tool error, so the model is told the
change was not made and can carry on without it — rather than the
conversation ending with a hole in it.

An approval that is never answered times out after five minutes, and the tool
reports that nothing was changed. The turn does not hang.

### Making agent edits feel like user edits

- The agent writes through `commands::add_cell`, `commands::set_source`,
  `commands::set_chart` — the same functions the UI calls — so the cell lands
  with the same stale/blocked/run semantics as a hand edit: dependents go
  stale, a failed cell blocks its dependents.
- Writing a cell and running it are separate, visible steps. The agent's
  first run can fail; the error is a normal tool result and the model sees the
  DuckDB error text, so it can fix its own cell.
- The approval card shows the diff *before* the change, so the user sees the
  cell that will appear, not just a name.

### Running cells and waiting

`cell_run` returns nothing; results arrive later on the `notebook://updated`
event, and the run holds a global `Workspace.running` flag that also blocks
undo, kernel restart and notebook switching. A tool that runs cells therefore
has to wait for the run to settle — and, since the tool runs in Rust, it can
do that properly.

Phase 3 adds a completion signal to the runner (a `tokio::sync::Notify` or a
watch channel on the workspace) so a new `run_and_wait` helper can await the
run and then collect the affected cells' outputs. It gives up if the user
stops the run, and reports "a run is already in progress" rather than hanging.

### Context

The context is assembled per turn by Rust and sent alongside the prompt:

- the notebook's cells and states,
- the active cell and any selection,
- the pinned table in the Explorer,
- the catalog and the project files.

`list_context` returns the same material on demand, so the model can pull
more detail when it needs it. The system prompt carries the *rules* (the
reactive graph, one definition per name, the cell kinds, the tool catalog,
the house style) and the per-turn message carries the *state*.

The system prompt also carries the **role**, because "help the user do their
job" is a behaviour, not a mood. It says, in the app's own plain voice:

- The user is the analyst. The assistant is a colleague who reads, explains
  and proposes; it does not take over the notebook.
- It explains before it acts, and it says what it changed. It uses the user's
  names — the table names, the result names, the cell numbers — not its own.
- It prefers the smallest change that answers the question: one cell, not a
  rewrite of the notebook.
- It says what it does not know, and what it could not do. A failed tool is
  reported, not hidden.
- It writes like the app does: plain verbs, no filler, no restating the
  question back, no closing summary of what it just said.
- It does not apologise for errors it caused; it fixes them or reports them.

---

## 8. The settings area

The user asked for a place to set up the LLM and the API. A dialog,
`src/components/AgentSettings.tsx`, opened from the Assistant pane's header
and from the command palette ("Agent settings…").

| Control | Stored where | Notes |
|---|---|---|
| Provider | `settings.json` (`<app_data_dir>`) | Anthropic first; the list comes from the sidecar's catalog, so adding a provider is one registration there and one env-var mapping in Rust |
| Model | `settings.json` | filtered by provider, from pi-ai's catalog. The published 1.12.0 package ships `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5` and `claude-fable-5-2`; the local 0.82.1 checkout's list is generated at build time (§4.3), so the exact ids must be read off the hydrated data rather than assumed |
| API key | **OS keychain** via the `keyring` crate | write-only in the UI; never in `localStorage`, never in a project file; never sent to the renderer |
| Thinking level | `settings.json` | off / low / medium / high |
| Approval mode | `settings.json` | "ask before every write" for now |

The key never reaches the renderer: Rust reads it from the keychain and hands
it to the sidecar over the local pipe, per turn.

The pane's empty state — "no model configured" — links straight to this
dialog, so the first-run path is one click.

---

## 9. The agent in the app

### 9.1 The right sidebar is the home of the conversation

Column 4 — the Assistant — is where anything to do with the agent happens:
the conversation, the tool activity, the approvals, the settings, the
transcript. It is already the app's collapsible outer rail (`⌥⌘B`), so it is
the natural home for a panel the user returns to.

The rule that follows from it:

> **The notebook contributes context, never content.** The notebook may offer a
> way to ask about the thing under the pointer. It never shows the agent's
> answers, its progress, its tool calls, or its diffs.

Everything an agent says stays in the sidebar. A user who is deep in a
notebook can scroll, edit and run cells with the assistant thinking in the
background, and look over when it is done.

**Naming.** The pane is called **Assistant** in the app, and that is the word
the interface uses — "Ask the assistant about this cell", not "Ask the agent".
This plan says "the agent" because that is what it is; the UI says
"assistant", because that is what the user is talking to. The same rule
applies to the settings dialog: "Assistant model", "Assistant API key".

### 9.2 The chip is the only channel from the notebook to the agent

A help button does three things, and nothing else:

1. attaches a **context chip** to the Assistant's composer,
2. focuses the right sidebar and its composer,
3. pre-fills a short suggested question, with the text selected so typing
   replaces it.

A chip is a **pointer, not a payload**. It names a thing — "Cell 3", "orders",
"Cell 4 error" — and the agent asks Rust for that thing's contents when it
wants them. So the notebook never ships cell sources, table rows or file
contents into the conversation; the agent fetches them, through the same tools
and the same approval rules as everything else. A chip that names something
stale is also not a problem: the agent reads the current state when it acts.

| Chip | Icon | Attached by | What the agent can read |
|---|---|---|---|
| `Cell 3` | `Code` | the cell header | the cell's source, kind, state and output |
| `Cell 4 error` | `Code` | the error block | the cell's source and the error text |
| `3 cells` | `Files` | the selection bar | all three sources, and the edges between them |
| `orders` | `Table2` | the Explorer | the table's columns, rows and profile |
| `Notebook` | `FileText` | the empty state | every cell, the catalog and the project files |

Chips reuse the pane's existing `.chip` style (22px tall, radius 11, hairline
border, `--fs-xs` text) and the `.chip button` pattern that is already in the
CSS for removing one. The chip row sits directly above the composer.

### 9.3 The help buttons in the notebook

Four places in the notebook, one in the Explorer. Each is placed where the user
already is when the question arises, and each appears only when it applies.

**1. The cell header.** A hover-only icon button, in the same family as the
output chevron and the drag grip:

```
┌──────────────────────────────────────────────────────────────────────┐
│▌ sql   q1          ✓ ok 12ms                      ▾   ▶   ?   ⠿   ⋯  │
└──────────────────────────────────────────────────────────────────────┘
   kind  name         state                    output run ask grip  menu
```

`.iconbtn.hover-only`, 13px icon at strokeWidth 1.5, `aria-label` and tooltip
"Ask about this cell". It sits between the run button and the grip, because
it acts on the cell the way run does.

The glyph is lucide's `CircleQuestionMark`, not `Sparkles`. A sparkle says
"magic happens here"; a question mark says "ask about this", which is what the
button does and what the assistant is for. The app is technical and
restrained, and the ✨ treatment is the default that every AI product reaches
for — it would read as a feature announcement rather than a tool.

**2. The error block.** A link at the end of the error, because a failure is
the moment a user most wants help:

```
┌──────────────────────────────────────────────────────────────────────┐
│▌ sql   q2          ✗ error                                            │
│  Catalog Error: Table with name q1 does not exist!                    │
│  Ask about this error                                                 │
└──────────────────────────────────────────────────────────────────────┘
```

`.link`, `--accent`, underline on hover — the same treatment as "Explore" and
"Edit in Explorer". This is the one place the suggestion is pre-filled rather
than left to the user, because the intent is unambiguous: "How do I fix this?"

**3. The selection bar.** When several cells are picked, the bar that already
offers run, move, duplicate and delete gains an ask action, separated from
the manipulating ones by the count it already shows:

```
┌────────────────────────────────────────────────────────────────────────┐
│ 3 cells   Ask about these  │  Run   ↑   ↓   Duplicate   Delete   ✕      │
└────────────────────────────────────────────────────────────────────────┘
```

A `.btn` like its neighbours, placed right after the count and a hairline
before "Run", because asking is a different kind of act from mutating.

**4. The empty notebook.** An invitation, since an empty screen should offer
the next move:

```
  This notebook is empty.

  Add a cell, or ask about this project.
```

### 9.4 And one in the Explorer

The Explorer's table view footer already carries "12,481 rows × 7 columns".
It gains a link on the right:

```
  12,481 rows × 7 columns                              Ask about this table
```

The Explorer is where "what is in this data" gets asked, and the Explorer sits
directly beside the Assistant, so the round trip is short.

### 9.5 What each button asks

The suggested question is pre-filled and selected — one keystroke to accept,
and any other keystroke replaces it. It is chosen from the cell's state, so it
is never wrong:

| Where | Chip | Suggested question |
|---|---|---|
| Cell header, result ready | `Cell 3` | "What does this result show?" |
| Cell header, never run | `Cell 3` | "What will this produce?" |
| Cell header, a chart | `Cell 3` | "What does this chart show?" |
| Cell header, markdown | `Cell 3` | "Help me write this section." |
| Error block | `Cell 4 error` | "How do I fix this?" |
| Selection bar | `3 cells` | "What do these cells do together?" |
| Explorer table | `orders` | "What is in this table?" |
| Empty notebook | `Notebook` | "What can I do with this data?" |

### 9.6 Keyboard

`⌘⇧A` — "Ask the assistant about this cell" — for the cell under the pointer
or the active one, whichever is current. It is the same action as the cell
header button, and it is listed in the shortcuts dialog (`⌘/`) next to the
rest.

The command palette gains one entry, "Ask the assistant…", which opens the
composer with no chip attached — the general case, where the user brings
their own context in the message.

### 9.7 How this is built

Nothing new is needed to carry the interaction:

- `useApp.focusPane('assistant')` already exists, and `App.tsx:29` already
  points the focus at the assistant's textarea.
- The store needs two fields — `draft` (the composer's text) and `attached`
  (the chips) — and one action, `ask(context)`, which sets both and calls
  `focusPane`.
- `src/lib/ask.ts` holds the mapping from a place in the app to a chip, so
  the cell header, the error block, the selection bar and the Explorer all
  call the same three lines.

---

## 10. Phases

Each phase ends with something usable. Effort is a rough guide for one
engineer, not a commitment.

### Phase 0 — Decisions, dependencies, CSP

- Add the `agent/` package to `pnpm-workspace.yaml` and create its manifest
  with pi's packages resolved from the local checkout (§4.3).
- Turn the Content Security Policy on in `src-tauri/tauri.conf.json` (the
  README lists it as "not done yet"). Because the renderer makes no outbound
  requests, the CSP stays tight:
  `default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; …`
  No model provider needs to be allowed.
- Extend `<app_data_dir>/settings.json` (`src-tauri/src/commands.rs:42`) with
  an `agent` section: provider, model id, thinking level, approval mode.
- Add the `keyring` crate for the OS keychain.
- Write this plan into `docs/agent-plan.md`; add the decision to
  `docs/tech-stack.md` (the "Agents later" row) and `docs/design.md`
  (the Assistant section).

**Done when** the CSP is on with the app still working, and the `agent/`
package builds against the local pi checkout.

### Phase 1 — The sidecar, the supervisor, and the settings area

*The pipeline exists before any intelligence does.*

- **The sidecar** (`agent/src/main.ts`): starts, redirects
  `process.stdout.write` to stderr, prints a `ready` message with its version
  and the model catalog, and accepts `configure` + `catalog` + `prompt`.
  It creates an `AgentHarness` with the catalog Rust sent it, and forwards
  `tool_call` messages to Rust.
- **The supervisor** (`src-tauri/src/agent.rs`): spawns the sidecar (mirroring
  `src-tauri/src/sidecar.rs`), routes messages, owns the pending-approval and
  pending-tool-call maps, the watchdog, the abort path and the status.
- **Node runtime detection**: `ANALYZER_NODE` → downloaded pack → system Node,
  mirroring the Python interpreter search (`src-tauri/src/sidecar.rs:275`).
- **The settings area** (§8) and the Assistant pane rewritten: message list,
  streamed text, tool-call cards, stop button, the sidecar's status, and the
  "no model configured" empty state.

**Done when** a user picks a model, pastes a key, sends "hello", and watches a
streamed reply appear in the pane — with no notebook access yet — and can kill
the sidecar without the app noticing.

### Phase 2 — Read tools, and the first help buttons

*The agent can see the data, and the user can hand it something to look at.* (Built.)

- The tool catalog in Rust: `list_context`, `describe_table`,
  `profile_table`, `preview_table`, `read_cell`, `list_files`, `read_file`.
- **New Rust command** `agent_query(sql, limit)`: parse with `sqlparser`,
  reject anything but `SELECT`/`WITH`, wrap in a `LIMIT`, run through the
  engine with a deadline and `engine.interrupt()`, and return a small JSON
  structure (columns, rows as strings, truncated flag, elapsed ms). The row
  and byte caps are enforced in Rust, not in TypeScript, so they cannot be
  bypassed.
- **New Rust command** `agent_read_file(path, maxBytes)`: resolve inside the
  project root, refuse to escape it, refuse binary files.
- The sidecar forwards the catalog to pi; the model starts calling tools.
- **The chip mechanism** (§9.2): the store's `draft` and `attached` fields,
  the `ask(context)` action, and the composer chip row reusing the pane's
  existing `.chip` style.
- **The first two help buttons**: the cell header's hover-only ask button and
  the error block's "Ask about this error" link (§9.3).

**Done when** "which columns have missing values in the sales file?" is
answered correctly from the real data, "drop table foo" is refused and
reported to the model as a tool error, and clicking the ask button on a cell
puts "Cell 3" in the assistant's composer with the question ready to send.

### Phase 3 — Write tools, approvals, running cells

*The agent can do work, under supervision.* (Built.)

- The write half of the catalog: `add_cell`, `update_cell`, `delete_cell`,
  `rename_cell`, `set_chart`, `write_file`.
- **The approval gate**: the pending-approval map, the `agent://approval`
  event, the `agent_approve` command, and the card in the pane
  (`src/components/ApprovalCard.tsx`) showing the tool, its arguments and a
  diff of the change.
- **`run_cells` with `run_and_wait`**: a completion signal on the runner, so a
  tool can run cells and collect their outputs.
- The agent's writes go through `commands.rs`, so the notebook updates live and
  ⌘Z undoes the agent's work in one step.

**Done when** "add a cell that groups orders by month" leaves a correct SQL
cell in the notebook, the user watched the edit, ⌘Z removes it, and a rejected
edit comes back to the model without the cell being created.

### Phase 4 — Charts and visualisation

*Charts are the point of the app; the agent must produce them well.* (Built.)

- The agent writes `ChartSpec` values, so it must know the spec's vocabulary
  and the column names. `describe_table` supplies both; the system prompt
  supplies the spec's shape — the marks, when to aggregate, what `color` and
  `time_unit` are for.
- `set_chart` and `add_chart` check the chart against the source table before
  writing: the mark, the aggregate, the order and the time unit have to be
  ones the app knows, and every column has to be a column of that table. When
  it is not, the tool says which column is missing and lists the ones that are
  there, so the assistant can correct itself.
- `add_chart` puts the chart in the cell as it creates it, so the chart costs
  one approval and one undo, not two.
- Affordances from the UI into the agent: "Ask the agent to chart this" on a
  pinned table, "Explain this cell" on a cell.
- The charts the agent builds use the same renderer and the same palette as
  the user's own charts (`src/components/ChartFigure.tsx`,
  `src/lib/series.ts`) — no separate chart path for the agent.

**Done when** the agent's chart is visually identical to one built by hand in
the Explorer, including in dark mode, and updates when its source cell re-runs.
(Checked: the assistant's chart draws, it follows its source cell when that
cell re-runs, and a chart naming a column the table does not have is refused
without creating anything.)

### Phase 5 — Context and ergonomics

(Built.)

- The rest of the help buttons (§9.3): the selection bar's "Ask about these",
  the Explorer's "Ask about this table", the empty notebook's invitation, and
  the `⌘⇧A` shortcut with its entry in the shortcuts dialog.
- The two mock context chips become real: the notebook, the active cell, the
  selection, the pinned table.
- `@`-mentions: `@cell 3`, `@orders`, `@orders.csv`.
- "Explain this cell" — the current cell's source and output go into the turn
  automatically.
- Steering: while the agent is working, the user can type a correction
  (pi's `steer`, relayed through `agent_steer`) and the agent changes course
  mid-run.
- The agent can ask the user a question and wait for the answer.

**Done when** the agent reliably does the right thing about *the thing the user
is looking at*, without the user restating it, and the whole way in is four
buttons and one shortcut.

### Phase 6 — Sessions and persistence

(Built. The conversations are kept in the app's own folder, under
`agent/<account>/<project>/`, rather than in the project folder as first
planned: a transcript can hold the user's data, and it should not end up in
their project, or in their version control, by accident. The association with
the project is kept, and the assistant's IPC lives in `src/lib/agent-ipc.ts`
so that it is one module rather than part of the app's.)

- Conversations are stored per project, using pi's session machinery
  (`SessionManager`; optionally `@earendil-works/pi-storage-sqlite-node`), so a
  session survives a restart.
- The pane lists recent sessions and can resume or clear one.
- Multi-notebook awareness: the agent is told which notebook is active and can
  switch or open another.

**Done when** closing and reopening the app restores the conversation and the
agent still knows the notebook's state.

### Phase 7 — Hardening, and the things that are not nice to do late

(Built.)

- **Key handling.** The keychain is the only store; the key never reaches the
  renderer; the sidecar holds it for the turn and drops it after.
- **Audit trail.** Every tool call is logged to
  `<app_data_dir>/agent-log.jsonl`: tool, arguments, result summary, approval
  decision. The user can read it; a bug report can include it.
- **Permission matrix.** A per-tool on/off switch, persisted per project.
- **Limits.** A cap on tool calls per turn and on the agent's wall-clock time,
  so a runaway loop is stoppable.
- **Crash drills.** Kill the sidecar mid-turn, mid-tool-call and mid-stream;
  the app must stay usable and the pane must explain what happened.
- **CSP final.** Audited against what the app now needs.
- **Docs.** `docs/tech-stack.md` and `docs/design.md` updated from "agents
  later" to what actually shipped. README updated.

---

## 11. Testing

The repo has **no frontend test runner** — only Rust `#[cfg(test)]` modules,
Python `unittest`, and the scripted dev probe (`src/dev/probe.ts`).

- **Vitest** for the frontend (`pnpm test`), on jsdom:
  - the assistant's store — a turn, steering, what it waits for, conversations;
  - what the pane draws in each state, and what it leaves out.
- **The sidecar's own suite** (`pnpm --filter analyzer-agent test`): the
  protocol framing — split chunks on newlines, survive a partial line — and a
  conversation written to disk and read back.
- **Rust tests** for the tool catalog:
  - `agent_query`: the statement whitelist, the row and byte caps, the
    timeout;
  - `agent_read_file`: the path-escape refusal;
  - the approval gate: a write blocks until a decision arrives, and a
    rejection returns a tool error rather than mutating anything.
- **A protocol smoke test** between Rust and the sidecar: spawn both, run one
  turn against a stub model, assert the events arrive in order.
- **Isolation tests** — the ones that matter for §6:
  - the sidecar's environment contains no inherited secrets;
  - the catalog contains no tool that is not Rust-backed;
  - killing the sidecar mid-turn leaves the notebook usable and the run
    reported as interrupted.
- **Parallel tests** — the ones that matter for §6.4:
  - an agent query issued while a cell is running returns "the notebook is
    running a cell" instead of blocking;
  - an agent write issued while a cell is running is refused, not queued;
  - an unanswered approval returns "nothing was changed" instead of hanging;
  - a turn that is in flight does not stop the user editing and running cells.
- **Help-button tests** — the probe drives them, since they are DOM:
  - the cell header's ask button attaches `Cell 3` and focuses the composer;
  - the error block's link attaches `Cell 4 error` and pre-fills "How do I fix
    this?";
  - the selection bar's button attaches `3 cells`;
  - every chip can be removed, and removing it removes the context.
- **The probe** carries `agent`, `agent-turn`, `agent-write`, `agent-refuse`,
  `agent-run` and `agent-chart*` phases. The probe drives the real UI and reports `[ui]` lines to
  the terminal; it is the only UI verification path on this machine (no screen
  recording, no inspector), so the agent's UI needs probe coverage, not
  screenshots. The write phases check the thing that matters: the cell count
  does not change while the assistant waits, and changes only after the user
  says yes.
- **A scripted provider.** pi ships a faux provider that answers with a
  script. The sidecar uses it when `ANALYZER_AGENT_FAUX` holds a JSON array of
  steps, so the whole loop — message, tool call, tool result, answer — can be
  run without a key and without a network. The sidecar's own test suite drives
  it (`agent/test/sidecar.test.mjs`), and the probe drives the same script
  through the real app.

---

## 12. Risks

| Risk | Impact | Fallback |
|---|---|---|
| **Building against the local pi checkout.** The repo has no `dist/`, uses explicit `.ts` import specifiers, and its model catalog is generated (gitignored) rather than committed. | The sidecar does not build, or the model picker is empty. | Run `npm run hydrate:model-data` in the checkout and keep the generated data; or fall back to a `file:` dependency on the built packages, or to the published npm packages. Validate in Phase 0, first thing. |
| **The Node runtime is a new distribution problem.** Every user needs Node 22.19+, and the app has never shipped a runtime. | The Assistant pane cannot start. | The download-on-first-launch pack (the Python precedent); a system Node fallback; the app is fully usable without the agent. |
| **pi is young.** The checkout is 0.82.1; npm's latest is 1.12.0, which has already changed the tool-schema API (pi-schema instead of typebox). | API churn. | Pin the checkout; keep all pi usage inside `agent/` so an upgrade touches one directory. |
| **The sidecar dies mid-turn.** | The turn is lost. | The supervisor marks it `error`, fails the in-flight tool calls with a clear message, and offers a restart. The notebook is untouched. |
| **The API key is in the sidecar's memory.** | A compromised sidecar could read it. | The sidecar has no ambient tools and no model-driven code execution; pi's `codemode` and `pi-mcp` are deliberately not enabled. |
| **A bad agent edit ruins a notebook.** | Lost work. | Every write is approved first and undoable in one ⌘Z step; deletes show the diff; the audit log records what happened. |
| **A runaway query hangs the app.** | The UI freezes — the engine is behind one `Mutex`. | `agent_query` runs under a deadline and calls `engine.interrupt()`; row and byte caps; the agent cannot issue DDL at all. |
| **The protocol drifts between Rust and TypeScript.** | Silent breakage. | One catalog in Rust, sent to the sidecar at startup; the sidecar holds no business logic; a protocol smoke test runs in CI. |
| **Model drift.** The agent's behaviour depends on the model. | Inconsistent results. | Pin a default model in settings; keep the tool set small and strict so behaviour is stable across models. |

---

## Appendix — facts this plan relies on

- The reactive graph is `Graph` in `src-tauri/src/notebook.rs:207`;
  `downstream(id)` returns a cell and everything that depends on it, in
  dependency order; `mark_stale` marks a cell and its dependents stale.
- The runner is one spawned task (`src-tauri/src/runner.rs:14`) that runs cells
  **sequentially** in graph order. A cell whose ancestor failed becomes
  `Blocked`. `CellState::Queued` exists but is never assigned.
- `Workspace.running` is global across notebooks, and it blocks undo/redo,
  kernel restart and notebook switching with the `BUSY` error.
- History is snapshot-based (`src-tauri/src/history.rs`): an `Entry` holds the
  whole document *before* the change plus a `Change` label
  (`Add | Delete | Move | Duplicate | Source | Name | Chart`). Typing in one
  cell coalesces into one step. **Running a cell is not a history step.**
- `Cell.analysis` (defs/uses) is never sent to the frontend. The agent gets
  the graph edges from `NotebookView.edges` instead.
- Python cells take their name from their first non-import definition
  (`src-tauri/src/commands.rs:586`); only SQL cells can be renamed.
- Chart cells are never "run". Their data is fetched at render time by
  `api.chartData(spec)`, and the engine builds the aggregation in SQL
  (`src-tauri/src/engine.rs:468`).
- A table output is a *reference* to a catalog object, not inline data; the
  rows are fetched separately over Arrow IPC (`table_fetch`).
- The Python kernel's static rule violations used to be silently dropped: the
  kernel sends `errors` (a list) and Rust expected `error` (a string)
  (`src-tauri/src/sql.rs:22` vs `sidecar/analyzer_kernel/analysis.py:121`), so
  only SQL cells could surface a `problem`. **Fixed** in the 2026-12-26
  bug-fix pass — `Analysis` now carries `errors: Vec<String>`
  (`src-tauri/src/sql.rs:25`) — so the agent can rely on rule feedback.
- The Python sidecar's stdout discipline (`sidecar/analyzer_kernel/__main__.py:20-30`
  keeps a private copy of fd 1 and redirects fd 1 to stderr) is the model for
  the Node sidecar's stdout handling.
- pi's own lifecycle vocabulary for a supervised agent process —
  `starting / online / stopping / stopped / error`, unexpected-exit
  handling, and "on restart, nothing is running" — is
  `packages/server/src/supervisor.ts`, and we copy it.
