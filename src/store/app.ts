// One store for everything the app knows. The backend owns the notebook; this mirrors it.

import { create } from 'zustand';

import { findMatches, keepIndex, type Match } from '../lib/find';
import { api } from '../lib/ipc';
import { applyPrefs, loadPrefs, type Prefs, type ThemePref } from '../lib/theme';
import type { CatalogItem, Cell, ChartSpec, ConnectionInput, Filter, NotebookView, Project, PythonInfo } from '../lib/types';

export type ExplorerView = 'table' | 'chart' | 'profile';
export type PaneId = 'sources' | 'notebook' | 'explorer' | 'assistant';

export interface Toast {
  id: number;
  kind: 'error' | 'info';
  text: string;
}

/** The find box: what was typed, where it occurs, and which occurrence is shown. */
export interface FindState {
  open: boolean;
  query: string;
  matches: Match[];
  index: number;
}

/** How a pinned table is looked at. The table view and the profile share it. */
export interface TableState {
  sort: { column: string; desc: boolean } | null;
  filters: Filter[];
}

/** Something for one of the side panels to do. `seq` makes repeats distinct. */
export interface PanelCommand {
  side: 'left' | 'right';
  action: 'toggle' | 'expand';
  seq: number;
}

interface AppState {
  ready: boolean;
  version: string;
  python: PythonInfo | null;
  project: Project | null;
  catalog: CatalogItem[];
  /** Table name to column names, for SQL completion. */
  schema: Record<string, string[]>;
  nb: NotebookView | null;
  pinned: string[];
  activePin: string | null;
  view: ExplorerView;
  /** Sort and filters, per pinned table. */
  tables: Record<string, TableState>;
  /** The chart cell the Explorer's builder is editing, if any. */
  builderCell: string | null;
  /** The chart being built, per source table, kept while the user moves around. */
  chartDrafts: Record<string, ChartSpec>;
  prefs: Prefs;
  toasts: Toast[];
  /** Goes up whenever table data may have changed, so views that show data know to refetch. */
  dataVersion: number;
  /** The cell the user is working in. */
  activeCell: string | null;
  /** Cells picked for a bulk action, and the cell a range is measured from. */
  selected: string[];
  anchor: string | null;
  paletteOpen: boolean;
  find: FindState;
  panelCommand: PanelCommand | null;
  focusRequest: { pane: PaneId; seq: number } | null;

  init: () => Promise<void>;
  apply: (view: NotebookView) => void;
  /** Awaits a command, shows its error if it fails, and applies the snapshot it returns. True when it worked. */
  act: (work: Promise<unknown>) => Promise<boolean>;
  toast: (kind: Toast['kind'], text: string) => void;
  dismissToast: (id: number) => void;
  refreshCatalog: () => Promise<void>;
  setProject: (project: Project) => void;
  /** Attaches a database. True when it worked. */
  addConnection: (input: ConnectionInput) => Promise<boolean>;
  removeConnection: (name: string) => Promise<boolean>;
  setPython: (python: PythonInfo) => void;
  pin: (name: string) => void;
  unpin: (name: string) => void;
  /** Makes a pinned result active without changing the view. */
  selectPin: (name: string) => void;
  setView: (view: ExplorerView) => void;
  setSort: (name: string, sort: TableState['sort']) => void;
  setFilters: (name: string, filters: Filter[]) => void;
  /** Sorts by a column: ascending, then descending, then not at all. */
  toggleSort: (name: string, column: string) => void;
  /** Starts or stops editing a chart cell in the Explorer's builder. */
  editChart: (cellId: string | null, spec?: ChartSpec) => void;
  setChartDraft: (spec: ChartSpec) => void;
  setTheme: (theme: ThemePref) => void;
  setActiveCell: (id: string | null) => void;
  setSelected: (ids: string[]) => void;
  toggleSelected: (id: string) => void;
  /** Selects every cell from `fromId` to `toId`, in notebook order. */
  selectRange: (fromId: string, toId: string) => void;
  setAnchor: (id: string | null) => void;
  setPaletteOpen: (open: boolean) => void;
  openFind: () => void;
  closeFind: () => void;
  setFindQuery: (query: string) => void;
  stepFind: (delta: number) => void;
  commandPanel: (side: 'left' | 'right', action: PanelCommand['action']) => void;
  /** Brings a column forward: the side panels expand first, then the column takes focus. */
  focusPane: (pane: PaneId) => void;
}

const isView = (value: unknown): value is NotebookView =>
  !!value && typeof value === 'object' && 'seq' in value;

/** What a failed command said, without the "Error: " a wrapper may add. */
export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error:\s*/, '') || 'Something went wrong';
}

/** The find state over a new set of cells, keeping the match on screen if it is still there. */
function findOver(find: FindState, cells: Cell[]): FindState {
  const matches = findMatches(cells, find.query);
  return { ...find, matches, index: keepIndex(matches, find.matches[find.index], find.index) };
}

let toastSeq = 0;
let requestSeq = 0;
const toastTimers = new Map<number, number>();

function sameSchema(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => a[k].length === b[k]?.length && a[k].every((c, i) => c === b[k][i]));
}

export const useApp = create<AppState>()((set, get) => ({
  ready: false,
  version: '',
  python: null,
  project: null,
  catalog: [],
  schema: {},
  nb: null,
  pinned: [],
  activePin: null,
  view: 'table',
  builderCell: null,
  chartDrafts: {},
  tables: {},
  prefs: loadPrefs(),
  toasts: [],
  dataVersion: 0,
  activeCell: null,
  selected: [],
  anchor: null,
  paletteOpen: false,
  find: { open: false, query: '', matches: [], index: 0 },
  panelCommand: null,
  focusRequest: null,

  init: async () => {
    try {
      const info = await api.info();
      set({ python: info.python, project: info.project, nb: info.notebook, version: info.version });
      await api.onNotebook((view) => get().apply(view));
      await get().refreshCatalog();
    } catch (err) {
      get().toast('error', `Could not start: ${errorText(err)}`);
    }
    set({ ready: true });
  },

  apply: (view) => {
    const prev = get().nb;
    if (prev && view.seq < prev.seq) return;
    set((s) => ({
      nb: view,
      activeCell: s.activeCell && view.cells.some((c) => c.id === s.activeCell) ? s.activeCell : null,
      builderCell: s.builderCell && view.cells.some((c) => c.id === s.builderCell) ? s.builderCell : null,
      find: s.find.open ? findOver(s.find, view.cells) : s.find,
      selected: s.selected.every((id) => view.cells.some((c) => c.id === id)) ? s.selected : s.selected.filter((id) => view.cells.some((c) => c.id === id)),
    }));
    // A finished run can add or drop tables.
    if (prev?.running && !view.running) {
      set((s) => ({ dataVersion: s.dataVersion + 1 }));
      void get().refreshCatalog();
    }
  },

  act: async (work) => {
    try {
      const result = await work;
      if (isView(result)) get().apply(result);
      return true;
    } catch (err) {
      get().toast('error', errorText(err));
      return false;
    }
  },

  toast: (kind, text) => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts.slice(-2), { id, kind, text }] }));
    toastTimers.set(id, window.setTimeout(() => get().dismissToast(id), kind === 'error' ? 10000 : 4000));
  },

  dismissToast: (id) => {
    window.clearTimeout(toastTimers.get(id));
    toastTimers.delete(id);
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  refreshCatalog: async () => {
    try {
      const catalog = await api.catalog();
      const schema: Record<string, string[]> = {};
      await Promise.all(
        catalog.slice(0, 40).map(async (item) => {
          try {
            // Only the columns: counting the rows of every table after each run would be slow.
            const columns = await api.tableColumns(item.name);
            // A table in an attached database is completed by its own name.
            schema[item.name.split('.').pop() ?? item.name] = columns.map((c) => c.name);
          } catch {
            // The table was dropped between listing and describing it.
          }
        }),
      );
      // Keep the same object when nothing changed, so editors are not reconfigured after every run.
      set((s) => ({ catalog, schema: sameSchema(s.schema, schema) ? s.schema : schema }));
    } catch (err) {
      get().toast('error', errorText(err));
    }
  },

  setProject: (project) =>
    set((s) => ({
      project,
      pinned: [],
      activePin: null,
      builderCell: null,
      chartDrafts: {},
      tables: {},
      activeCell: null,
      selected: [],
      anchor: null,
      dataVersion: s.dataVersion + 1,
    })),

  addConnection: async (input) => {
    try {
      set({ project: await api.addConnection(input) });
      void get().refreshCatalog();
      return true;
    } catch (err) {
      get().toast('error', errorText(err));
      return false;
    }
  },

  removeConnection: async (name) => {
    try {
      set({ project: await api.removeConnection(name) });
      void get().refreshCatalog();
      return true;
    } catch (err) {
      get().toast('error', errorText(err));
      return false;
    }
  },

  setPython: (python) => set({ python }),

  pin: (name) =>
    set((s) => ({
      pinned: s.pinned.includes(name) ? s.pinned : [...s.pinned, name],
      activePin: name,
      view: 'table' as ExplorerView,
    })),

  unpin: (name) =>
    set((s) => {
      const pinned = s.pinned.filter((p) => p !== name);
      return {
        pinned,
        activePin: s.activePin === name ? (pinned[pinned.length - 1] ?? null) : s.activePin,
      };
    }),

  selectPin: (name) => set({ activePin: name }),

  setView: (view) => set({ view }),

  setSort: (name, sort) => set((s) => ({ tables: { ...s.tables, [name]: { sort, filters: s.tables[name]?.filters ?? [] } } })),

  setFilters: (name, filters) => set((s) => ({ tables: { ...s.tables, [name]: { sort: s.tables[name]?.sort ?? null, filters } } })),

  toggleSort: (name, column) => {
    const current = get().tables[name]?.sort ?? null;
    get().setSort(name, current?.column !== column ? { column, desc: false } : current.desc ? null : { column, desc: true });
  },

  editChart: (cellId, spec) =>
    set((s) => {
      // A spec without a table keeps whatever is already pinned.
      const source = spec?.source;
      const known = !!source && source.length > 0;
      return {
        builderCell: cellId,
        chartDrafts: spec ? { ...s.chartDrafts, [spec.source]: spec } : s.chartDrafts,
        view: cellId ? ('chart' as ExplorerView) : s.view,
        activePin: known ? source : s.activePin,
        pinned: known && !s.pinned.includes(source) ? [...s.pinned, source] : s.pinned,
      };
    }),

  setChartDraft: (spec) => set((s) => ({ chartDrafts: { ...s.chartDrafts, [spec.source]: spec } })),

  setTheme: (theme) => {
    const prefs = { ...get().prefs, theme };
    applyPrefs(prefs);
    set({ prefs });
  },

  setActiveCell: (id) => set({ activeCell: id }),

  setSelected: (ids) => set({ selected: ids }),

  toggleSelected: (id) => set((s) => ({ selected: s.selected.includes(id) ? s.selected.filter((x) => x !== id) : [...s.selected, id] })),

  selectRange: (fromId, toId) =>
    set((s) => {
      const cells = s.nb?.cells ?? [];
      const a = cells.findIndex((c) => c.id === fromId);
      const b = cells.findIndex((c) => c.id === toId);
      if (a < 0 || b < 0) return s;
      const [lo, hi] = a < b ? [a, b] : [b, a];
      return { selected: cells.slice(lo, hi + 1).map((c) => c.id) };
    }),

  setAnchor: (id) => set({ anchor: id }),

  setPaletteOpen: (open) => set({ paletteOpen: open }),

  openFind: () => set((s) => ({ find: findOver({ ...s.find, open: true }, s.nb?.cells ?? []) })),

  closeFind: () => set((s) => ({ find: { ...s.find, open: false } })),

  setFindQuery: (query) => set((s) => ({ find: { ...findOver({ ...s.find, query }, s.nb?.cells ?? []), index: 0 } })),

  stepFind: (delta) =>
    set((s) => {
      const count = s.find.matches.length;
      return count ? { find: { ...s.find, index: (s.find.index + delta + count) % count } } : s;
    }),

  commandPanel: (side, action) => set({ panelCommand: { side, action, seq: ++requestSeq } }),

  focusPane: (pane) => {
    if (pane === 'sources') get().commandPanel('left', 'expand');
    if (pane === 'assistant') get().commandPanel('right', 'expand');
    set({ focusRequest: { pane, seq: ++requestSeq } });
  },
}));
