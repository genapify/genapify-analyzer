// Mirrors the types the Rust backend serialises. See src-tauri/src/notebook.rs and engine.rs.

export type CellKind = 'sql' | 'python' | 'markdown' | 'chart';
export type CellState = 'never' | 'stale' | 'queued' | 'running' | 'ok' | 'error' | 'blocked';

export interface ColumnInfo {
  name: string;
  type: string;
}

export type Output =
  | { type: 'table'; name: string; rows: number; columns: ColumnInfo[] }
  | { type: 'text'; text: string }
  | { type: 'html'; html: string }
  | { type: 'image'; mime: string; data: string }
  | { type: 'svg'; svg: string }
  | { type: 'vega_lite'; spec: unknown }
  | { type: 'plotly'; spec: unknown }
  | { type: 'error'; ename: string; evalue: string; traceback: string[] };

export type ChartMark = 'bar' | 'line' | 'point' | 'area';
export type Aggregate = 'none' | 'sum' | 'avg' | 'count' | 'median' | 'min' | 'max';
export type TimeUnit = 'none' | 'day' | 'week' | 'month' | 'quarter' | 'year';

export type ChartOrder = 'none' | 'value_desc' | 'value_asc' | 'label';

export interface ChartSpec {
  source: string;
  mark: ChartMark;
  x: string;
  y: string | null;
  color: string | null;
  aggregate: Aggregate;
  time_unit: TimeUnit | null;
  title: string | null;
  /** How the categories are ordered: as the data comes, by value, or by label. */
  sort: ChartOrder;
  /** The bars run left to right instead of up. */
  horizontal: boolean;
  /** Coloured bars stack (true) or sit side by side (false). */
  stacked: boolean;
}

export interface Cell {
  id: string;
  kind: CellKind;
  name: string;
  source: string;
  chart: ChartSpec | null;
  state: CellState;
  reason: string | null;
  problem: string | null;
  error: string | null;
  /** Which outputs the cell has. The outputs themselves are fetched separately, by `outputs_rev`. */
  outputs_rev: number;
  duration_ms: number | null;
}

/** What a cell produced, as fetched by its id. */
export interface CellOutputs {
  id: string;
  rev: number;
  outputs: Output[];
}

export interface NotebookTab {
  path: string | null;
  name: string;
  dirty: boolean;
}

/** What an undo or redo step would do. */
export interface HistoryLabel {
  label: string;
  /** True when the step is a text edit, which an open editor can undo itself. */
  text: boolean;
}

export interface NotebookView {
  path: string | null;
  name: string;
  dirty: boolean;
  seq: number;
  cells: Cell[];
  edges: [string, string][];
  stale: number;
  running: boolean;
  tabs: NotebookTab[];
  active: number;
  undo: HistoryLabel | null;
  redo: HistoryLabel | null;
}

export interface ProjectFile {
  name: string;
  path: string;
  size: number;
  /** The name the engine knows this file by, when it can read the format. */
  view: string | null;
}

/** A database attached to the project. `path` is empty for a `postgres` connection, which is not kept. */
export interface Connection {
  name: string;
  kind: string;
  path: string;
}

export interface ConnectionInput {
  kind: string;
  name: string;
  path?: string;
  dsn?: string;
}

export interface Project {
  path: string;
  name: string;
  notebooks: string[];
  files: ProjectFile[];
  connections: Connection[];
}

export interface PythonInfo {
  available: boolean;
  version: string | null;
  path: string | null;
  error: string | null;
}

export interface AppInfo {
  version: string;
  python: PythonInfo;
  project: Project | null;
  notebook: NotebookView;
  /** The projects opened before, the most recent first. */
  recent: string[];
}

/** A project that was opened, and the projects opened before it. */
export interface Opened {
  project: Project;
  recent: string[];
}

export interface Catalog {
  /** What the user can browse. */
  items: CatalogItem[];
  /** Every object of the app's own database, including the ones it keeps to itself. */
  own: string[];
}

export interface CatalogItem {
  name: string;
  kind: string;
  rows: number | null;
  /** The attached database a table belongs to, unless it is one of the app's own. */
  database: string | null;
}

export interface TableInfo {
  name: string;
  rows: number;
  columns: ColumnInfo[];
}

export type FilterOp = 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_null' | 'not_null';

export interface Filter {
  column: string;
  op: FilterOp;
  value?: string;
}

export interface TableQuery {
  name: string;
  offset: number;
  limit: number;
  sort?: { column: string; desc: boolean } | null;
  filters?: Filter[];
}

export interface ColumnProfile {
  name: string;
  data_type: string;
  distinct: number;
  nulls: number;
  min: string | null;
  max: string | null;
  avg: string | null;
  bins: number[];
  top: [string, number][];
}

export const KIND_LABEL: Record<CellKind, string> = {
  sql: 'sql',
  python: 'python',
  markdown: 'markdown',
  chart: 'chart',
};

export const emptyChart = (source = ''): ChartSpec => ({
  source,
  mark: 'bar',
  x: '',
  y: null,
  color: null,
  aggregate: 'none',
  time_unit: null,
  title: null,
  sort: 'none',
  horizontal: false,
  stacked: true,
});
