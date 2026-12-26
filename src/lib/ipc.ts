// Typed wrappers over the Tauri commands. See src-tauri/src/commands.rs.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { tableFromIPC, type Table } from 'apache-arrow';

import type {
  AgentApproval,
  AgentAttachment,
  AgentSettings,
  AgentStatus,
  AgentToolCall,
  AppInfo,
  Catalog,
  CellKind,
  CellOutputs,
  ChartSpec,
  ColumnInfo,
  ColumnProfile,
  ConnectionInput,
  NotebookView,
  Opened,
  ProfileInput,
  Project,
  Session,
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
  openProject: (path: string) => call<Opened>('project_open', { path }),
  openNotebook: (path: string) => call<NotebookView>('notebook_open', { path }),
  createNotebook: (name: string) => call<NotebookView>('notebook_create', { name }),
  saveNotebook: () => call<NotebookView>('notebook_save'),
  saveNotebookAs: (name: string) => call<NotebookView>('notebook_save_as', { name }),
  saveAll: () => call<NotebookView>('notebook_save_all'),
  activateNotebook: (index: number) => call<NotebookView>('notebook_activate', { index }),
  closeNotebook: (index: number) => call<NotebookView>('notebook_close', { index }),

  addCell: (kind: CellKind, place?: { after?: string; before?: string }) =>
    call<NotebookView>('cell_add', { kind, after: place?.after ?? null, before: place?.before ?? null }),
  deleteCell: (id: string) => call<NotebookView>('cell_delete', { id }),
  moveCell: (id: string, index: number) => call<NotebookView>('cell_move', { id, index }),
  duplicateCell: (id: string) => call<NotebookView>('cell_duplicate', { id }),
  deleteCells: (ids: string[]) => call<NotebookView>('cells_delete', { ids }),
  moveCells: (ids: string[], down: boolean) => call<NotebookView>('cells_move', { ids, down }),
  duplicateCells: (ids: string[]) => call<NotebookView>('cells_duplicate', { ids }),
  setSource: (id: string, source: string) => call<NotebookView>('cell_set_source', { id, source }),
  setName: (id: string, name: string) => call<NotebookView>('cell_set_name', { id, name }),
  setChart: (id: string, chart: ChartSpec) => call<NotebookView>('cell_set_chart', { id, chart }),

  undo: () => call<NotebookView>('notebook_undo'),
  redo: () => call<NotebookView>('notebook_redo'),

  cellOutputs: (id: string) => call<CellOutputs>('cell_outputs', { id }),
  runCell: (id: string) => call<void>('cell_run', { id }),
  runCells: (ids: string[]) => call<void>('cells_run', { ids }),
  runStale: () => call<void>('run_stale'),
  runAll: () => call<void>('run_all'),
  stop: () => call<void>('run_stop'),
  restartKernel: () => call<void>('kernel_restart'),
  setupPython: () => call<void>('python_setup'),

  catalog: () => call<Catalog>('catalog'),
  tableInfo: (name: string) => call<TableInfo>('table_info', { name }),
  tableColumns: (name: string) => call<ColumnInfo[]>('table_columns', { name }),
  addConnection: (input: ConnectionInput) => call<Project>('connection_add', { ...input }),
  removeConnection: (name: string) => call<Project>('connection_remove', { name }),
  tableCount: (query: TableQuery) => call<number>('table_count', { query }),
  tableProfile: (name: string) => call<ColumnProfile[]>('table_profile', { name }),
  fetchTable: (query: TableQuery) => arrow('table_fetch', { query }),
  chartData: (spec: ChartSpec) => arrow('chart_data', { spec }),
  writeTextFile: (path: string, contents: string) => call<void>('write_text_file', { path, contents }),

  // Accounts.
  currentSession: () => call<Session | null>('auth_current'),
  login: (email: string, password: string, remember: boolean) => call<Session>('auth_login', { email, password, remember }),
  register: (name: string, email: string, password: string, remember: boolean) => call<Session>('auth_register', { name, email, password, remember }),
  logout: () => call<void>('auth_logout'),
  /** Removes an account whose password is lost, so that it can be created again. */
  resetAccount: (email: string) => call<void>('auth_account_reset', { email }),
  saveProfile: (profile: ProfileInput) => call<Session>('auth_profile_update', { profile }),
  changePassword: (current: string, next: string) => call<void>('auth_password_change', { current, next }),
  deleteAccount: () => call<void>('auth_account_delete'),
  clearRecent: () => call<string[]>('recent_clear'),
  /** The bytes of a picture the user chose. */
  readImage: (path: string) => call<ArrayBuffer>('image_read', { path }),

  /** Dev only: prints a line in the app's terminal. */
  report: (message: string) => call<void>('dev_report', { message }),

  // The assistant.
  agentStatus: () => call<AgentStatus>('agent_status'),
  agentSettings: () => call<AgentSettings>('agent_settings_get'),
  setAgentSettings: (settings: AgentSettings) => call<AgentSettings>('agent_settings_set', { settings }),
  setAgentKey: (provider: string, key: string) => call<void>('agent_key_set', { provider, key }),
  deleteAgentKey: (provider: string) => call<void>('agent_key_delete', { provider }),
  agentKeyHas: (provider: string) => call<boolean>('agent_key_has', { provider }),
  agentPrompt: (text: string, attachments: AgentAttachment[]) => call<string>('agent_prompt', { text, attachments }),
  agentApprove: (callId: string, approved: boolean) => call<void>('agent_approve', { callId, approved }),
  agentAbort: () => call<void>('agent_abort'),
  agentSteer: (text: string) => call<void>('agent_steer', { text }),
  agentReset: () => call<void>('agent_reset'),

  onNotebook: (cb: (view: NotebookView) => void): Promise<UnlistenFn> =>
    listen<NotebookView>('notebook://updated', (event) => cb(event.payload)),
  /** A line of output from the tools that set Python up. */
  onPythonSetup: (cb: (line: string) => void): Promise<UnlistenFn> => listen<string>('python://setup', (event) => cb(event.payload)),
  /** The window was asked to close while notebooks have unsaved changes. */
  onQuit: (cb: () => void): Promise<UnlistenFn> => listen('app://quit-requested', () => cb()),
  /** The assistant's answer, a piece at a time. */
  onAgentDelta: (cb: (payload: { requestId: string; text: string }) => void): Promise<UnlistenFn> =>
    listen<{ requestId: string; text: string }>('agent://delta', (event) => cb(event.payload)),
  /** The turn is over. */
  onAgentDone: (cb: (payload: { requestId: string }) => void): Promise<UnlistenFn> =>
    listen<{ requestId: string }>('agent://done', (event) => cb(event.payload)),
  /** Something went wrong. */
  onAgentError: (cb: (payload: { requestId: string; message: string }) => void): Promise<UnlistenFn> =>
    listen<{ requestId: string; message: string }>('agent://error', (event) => cb(event.payload)),
  /** A write is waiting for the user. */
  onAgentApproval: (cb: (payload: AgentApproval) => void): Promise<UnlistenFn> =>
    listen<AgentApproval>('agent://approval', (event) => cb(event.payload)),
  /** A tool started, finished or failed. */
  onAgentTool: (cb: (payload: AgentToolCall & { requestId: string }) => void): Promise<UnlistenFn> =>
    listen<AgentToolCall & { requestId: string }>('agent://tool', (event) => cb(event.payload)),
  /** The assistant's health changed. */
  onAgentStatus: (cb: (payload: AgentStatus) => void): Promise<UnlistenFn> =>
    listen<AgentStatus>('agent://status', (event) => cb(event.payload)),
};
