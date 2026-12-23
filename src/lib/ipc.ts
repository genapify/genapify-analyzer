// Typed wrappers over the Tauri commands. See src-tauri/src/commands.rs.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { tableFromIPC, type Table } from 'apache-arrow';

import type {
  AppInfo,
  CatalogItem,
  CellKind,
  ChartSpec,
  ColumnProfile,
  NotebookView,
  Project,
  TableInfo,
  TableQuery,
} from './types';

const call = <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);

async function arrow(cmd: string, args: Record<string, unknown>): Promise<Table> {
  const bytes = await call<ArrayBuffer>(cmd, args);
  return tableFromIPC(new Uint8Array(bytes));
}

export const api = {
  info: () => call<AppInfo>('app_info'),
  openProject: (path: string) => call<Project>('project_open', { path }),
  openNotebook: (path: string) => call<NotebookView>('notebook_open', { path }),
  createNotebook: (name: string) => call<NotebookView>('notebook_create', { name }),
  saveNotebook: () => call<NotebookView>('notebook_save'),
  activateNotebook: (index: number) => call<NotebookView>('notebook_activate', { index }),
  closeNotebook: (index: number) => call<NotebookView>('notebook_close', { index }),

  addCell: (kind: CellKind, after?: string) => call<NotebookView>('cell_add', { kind, after: after ?? null }),
  deleteCell: (id: string) => call<NotebookView>('cell_delete', { id }),
  moveCell: (id: string, index: number) => call<NotebookView>('cell_move', { id, index }),
  setSource: (id: string, source: string) => call<NotebookView>('cell_set_source', { id, source }),
  setName: (id: string, name: string) => call<NotebookView>('cell_set_name', { id, name }),
  setChart: (id: string, chart: ChartSpec) => call<NotebookView>('cell_set_chart', { id, chart }),

  runCell: (id: string) => call<void>('cell_run', { id }),
  runStale: () => call<void>('run_stale'),
  runAll: () => call<void>('run_all'),
  stop: () => call<void>('run_stop'),
  restartKernel: () => call<void>('kernel_restart'),

  catalog: () => call<CatalogItem[]>('catalog'),
  tableInfo: (name: string) => call<TableInfo>('table_info', { name }),
  tableCount: (query: TableQuery) => call<number>('table_count', { query }),
  tableProfile: (name: string) => call<ColumnProfile[]>('table_profile', { name }),
  fetchTable: (query: TableQuery) => arrow('table_fetch', { query }),
  chartData: (spec: ChartSpec) => arrow('chart_data', { spec }),

  /** Dev only: prints a line in the app's terminal. */
  report: (message: string) => call<void>('dev_report', { message }),

  onNotebook: (cb: (view: NotebookView) => void): Promise<UnlistenFn> =>
    listen<NotebookView>('notebook://updated', (event) => cb(event.payload)),
};
