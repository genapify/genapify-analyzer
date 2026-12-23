// One store for everything the app knows. The backend owns the notebook; this mirrors it.

import { create } from 'zustand';

import { api } from '../lib/ipc';
import { applyPrefs, loadPrefs, type Density, type Prefs, type ThemePref } from '../lib/theme';
import type { CatalogItem, ChartSpec, NotebookView, Project, PythonInfo } from '../lib/types';

export type ExplorerView = 'table' | 'chart' | 'profile';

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
  /** The chart cell the Explorer builder is editing, if any, and its draft. */
  builder: { cellId: string | null; spec: ChartSpec | null };
  prefs: Prefs;
  notice: string | null;
  /** Goes up whenever table data may have changed, so views that show data know to refetch. */
  dataVersion: number;

  init: () => Promise<void>;
  apply: (view: NotebookView) => void;
  /** Awaits a command, shows its error if it fails, and applies the snapshot it returns. */
  act: (work: Promise<unknown>) => Promise<void>;
  flash: (message: string) => void;
  refreshCatalog: () => Promise<void>;
  setProject: (project: Project) => void;
  pin: (name: string) => void;
  unpin: (name: string) => void;
  /** Makes a pinned result active without changing the view. */
  selectPin: (name: string) => void;
  setView: (view: ExplorerView) => void;
  editChart: (cellId: string | null, spec?: ChartSpec) => void;
  setTheme: (theme: ThemePref) => void;
  setDensity: (density: Density) => void;
}

const isView = (value: unknown): value is NotebookView =>
  !!value && typeof value === 'object' && 'seq' in value;

let noticeTimer: number | undefined;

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
  builder: { cellId: null, spec: null },
  prefs: loadPrefs(),
  notice: null,
  dataVersion: 0,

  init: async () => {
    try {
      const info = await api.info();
      set({ python: info.python, project: info.project, nb: info.notebook, version: info.version });
      await api.onNotebook((view) => get().apply(view));
      await get().refreshCatalog();
    } catch (err) {
      get().flash(`Could not start: ${err}`);
    }
    set({ ready: true });
  },

  apply: (view) => {
    const prev = get().nb;
    if (prev && view.seq < prev.seq) return;
    set({ nb: view });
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
    } catch (err) {
      get().flash(String(err));
    }
  },

  flash: (message) => {
    clearTimeout(noticeTimer);
    set({ notice: message });
    noticeTimer = window.setTimeout(() => set({ notice: null }), 6000);
  },

  refreshCatalog: async () => {
    try {
      const catalog = await api.catalog();
      set({ catalog });
      const schema: Record<string, string[]> = {};
      await Promise.all(
        catalog.slice(0, 40).map(async (item) => {
          try {
            const info = await api.tableInfo(item.name);
            schema[item.name] = info.columns.map((c) => c.name);
          } catch {
            // The table was dropped between listing and describing it.
          }
        }),
      );
      set({ schema });
    } catch (err) {
      get().flash(String(err));
    }
  },

  setProject: (project) => set((s) => ({ project, pinned: [], activePin: null, dataVersion: s.dataVersion + 1 })),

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

  editChart: (cellId, spec) =>
    set((s) => {
      // A spec without a table keeps whatever is already pinned.
      const source = spec?.source;
      const known = !!source && source.length > 0;
      return {
        builder: { cellId, spec: spec ?? null },
        view: cellId ? ('chart' as ExplorerView) : s.view,
        activePin: known ? source : s.activePin,
        pinned: known && !s.pinned.includes(source) ? [...s.pinned, source] : s.pinned,
      };
    }),

  setTheme: (theme) => {
    const prefs = { ...get().prefs, theme };
    applyPrefs(prefs);
    set({ prefs });
  },

  setDensity: (density) => {
    const prefs = { ...get().prefs, density };
    applyPrefs(prefs);
    set({ prefs });
  },
}));
