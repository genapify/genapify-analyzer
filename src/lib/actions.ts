// What the app does, as plain functions. The bars, menus, shortcuts and palette all call these.

import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save as saveFile } from '@tauri-apps/plugin-dialog';

import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { focusCell } from './cells';
import { useDialog } from './dialog';
import { errorText } from './errors';
import { copyText, toDelimited } from './export';
import { formatInt } from './format';
import { api } from './ipc';
import { emptyChart, type CellKind, type ChartSpec, type Filter, type NotebookTab, type TableQuery } from './types';

const app = () => useApp.getState();

/** More rows than this are not copied or exported; the app says so when it stops short. */
export const EXPORT_LIMIT = 50_000;

// ---- Notebooks ----

/** Saves the active notebook, asking for a name when it has no file yet. */
export async function save(): Promise<boolean> {
  const nb = app().nb;
  if (!nb) return false;
  if (nb.path) {
    const ok = await app().act(api.saveNotebook());
    if (ok) app().toast('info', 'Notebook saved');
    return ok;
  }
  const name = await useDialog.getState().promptFor({ title: 'Save notebook', label: 'Name', placeholder: 'analysis', confirm: 'Save' });
  if (!name) return false;
  const ok = await app().act(api.saveNotebookAs(name));
  if (ok) app().toast('info', 'Notebook saved');
  return ok;
}

export async function newNotebook(): Promise<void> {
  const name = await useDialog.getState().promptFor({ title: 'New notebook', label: 'Name', placeholder: 'analysis', confirm: 'Create' });
  if (name) await app().act(api.createNotebook(name));
}

export const openNotebook = (path: string): Promise<boolean> => app().act(api.openNotebook(path));

export async function closeTab(index: number): Promise<void> {
  const tab = app().nb?.tabs[index];
  if (!tab) return;
  if (tab.dirty) {
    const answer = await useDialog.getState().ask({
      title: `Save changes to ${tab.name}?`,
      body: 'Its changes will be lost if you do not save them.',
      actions: [
        { id: 'save', label: 'Save', kind: 'primary' },
        { id: 'discard', label: "Don't save", kind: 'danger' },
      ],
      cancel: 'Cancel',
    });
    if (answer === 'cancel') return;
    if (answer === 'save') {
      if (app().nb?.active !== index) await app().act(api.activateNotebook(index));
      if (!(await save())) return;
    }
  }
  await app().act(api.closeNotebook(index));
}

/** Asks what to do about notebooks with unsaved changes. Saving is not offered when one has no file. */
export async function askAboutUnsaved(dirty: NotebookTab[], consequence: string): Promise<string> {
  const unnamed = dirty.some((t) => !t.path);
  const title = dirty.length === 1 ? `${dirty[0].name} has unsaved changes` : `${dirty.length} notebooks have unsaved changes`;
  return useDialog.getState().ask({
    title,
    body: unnamed ? `${consequence} One of them has no file yet, so it cannot be saved.` : consequence,
    actions: [
      { id: 'save', label: 'Save all', kind: 'primary', disabled: unnamed },
      { id: 'discard', label: "Don't save", kind: 'danger' },
    ],
    cancel: 'Cancel',
  });
}

export async function openFolder(): Promise<void> {
  let dir: string | null;
  try {
    dir = await open({ directory: true, title: 'Open project folder' });
  } catch (err) {
    app().toast('error', errorText(err));
    return;
  }
  if (typeof dir === 'string') await openProject(dir);
}

/** Opens a project folder, after asking about unsaved notebooks. */
export async function openProject(path: string): Promise<void> {
  const dirty = app().nb?.tabs.filter((t) => t.dirty) ?? [];
  if (dirty.length) {
    const answer = await askAboutUnsaved(dirty, 'Opening another folder closes every open notebook.');
    if (answer === 'cancel') return;
    if (answer === 'save' && !(await app().act(api.saveAll()))) return;
  }
  try {
    const opened = await api.openProject(path);
    app().setProject(opened.project);
    app().setRecent(opened.recent);
    // The conversations and the tool switches the assistant shows are the ones of the
    // project that was open before.
    await useAgent.getState().init().catch(() => undefined);
  } catch (err) {
    app().toast('error', errorText(err));
  }
}

/** Closes the window for good, after asking about unsaved notebooks. */
export async function quit(): Promise<void> {
  const dirty = app().nb?.tabs.filter((t) => t.dirty) ?? [];
  if (dirty.length) {
    const answer = await askAboutUnsaved(dirty, 'Closing the app loses the changes in them.');
    if (answer === 'cancel') return;
    if (answer === 'save' && !(await app().act(api.saveAll()))) return;
  }
  await getCurrentWindow().destroy();
}

/** Signs out, after asking about unsaved notebooks. Every open notebook is closed on the way. */
export async function signOut(): Promise<void> {
  const dirty = app().nb?.tabs.filter((t) => t.dirty) ?? [];
  if (dirty.length) {
    const answer = await askAboutUnsaved(dirty, 'Signing out closes every open notebook.');
    if (answer === 'cancel') return;
    if (answer === 'save' && !(await app().act(api.saveAll()))) return;
  }
  // From the last tab to the first, so each index is still the tab it was.
  for (let index = (app().nb?.tabs.length ?? 0) - 1; index >= 0; index--) {
    if (!(await app().act(api.closeNotebook(index)))) return;
  }
  app().closePage();
  const wrong = await useAuth.getState().signOut();
  if (wrong) app().toast('error', wrong);
}

// ---- Cells ----

const cellIds = () => new Set(app().nb?.cells.map((c) => c.id) ?? []);
const fresh = (before: Set<string>) => app().nb?.cells.find((c) => !before.has(c.id));

/** Adds a cell and puts the caret in it. A chart cell opens in the Explorer's builder. */
export async function addCell(kind: CellKind, place?: { after?: string; before?: string }): Promise<void> {
  const before = cellIds();
  if (!(await app().act(api.addCell(kind, place)))) return;
  const cell = fresh(before);
  if (!cell) return;
  if (kind === 'chart') app().editChart(cell.id, emptyChart(app().activePin ?? ''));
  focusCell(cell.id);
}

/** Adds a SQL cell that already holds `source`, after the cell the user is in. */
export async function addSqlCell(source: string): Promise<void> {
  const before = cellIds();
  if (!(await app().act(api.addCell('sql', { after: app().activeCell ?? undefined })))) return;
  const cell = fresh(before);
  if (!cell) return;
  await app().act(api.setSource(cell.id, source));
  focusCell(cell.id);
}

export async function deleteCell(id: string): Promise<void> {
  const index = app().nb?.cells.findIndex((c) => c.id === id) ?? -1;
  if (!(await app().act(api.deleteCell(id)))) return;
  const cells = app().nb?.cells ?? [];
  const next = cells[Math.min(index, cells.length - 1)];
  if (next) focusCell(next.id);
}

export async function duplicateCell(id: string): Promise<void> {
  const before = cellIds();
  if (!(await app().act(api.duplicateCell(id)))) return;
  const copy = fresh(before);
  if (copy) focusCell(copy.id);
}

/** Moves a cell to position `to`, counted without the cell itself. */
export function moveCell(id: string, to: number): void {
  const cells = app().nb?.cells ?? [];
  const from = cells.findIndex((c) => c.id === id);
  if (from < 0) return;
  const target = Math.max(0, Math.min(cells.length - 1, to));
  if (target !== from) void app().act(api.moveCell(id, target));
}

export const moveCellBy = (id: string, delta: number): void =>
  moveCell(id, (app().nb?.cells.findIndex((c) => c.id === id) ?? 0) + delta);

/** Moves the cell the user is in with the keyboard, and keeps the caret with it. */
export async function nudgeCell(id: string, delta: number): Promise<void> {
  const cells = app().nb?.cells ?? [];
  const from = cells.findIndex((c) => c.id === id);
  const to = Math.max(0, Math.min(cells.length - 1, from + delta));
  if (to !== from && (await app().act(api.moveCell(id, to)))) focusCell(id);
}

// ---- Several cells at once ----

/** Runs the picked cells and what depends on them, as one run. */
export const runCells = (ids: string[]): Promise<boolean> => app().act(api.runCells(ids));

export async function deleteCells(ids: string[]): Promise<void> {
  if (await app().act(api.deleteCells(ids))) app().setSelected([]);
}

/** Moves the picked cells one place up or down, as one block. */
export async function moveCells(ids: string[], down: boolean): Promise<void> {
  await app().act(api.moveCells(ids, down));
}

export async function duplicateCells(ids: string[]): Promise<void> {
  const before = cellIds();
  if (!(await app().act(api.duplicateCells(ids)))) return;
  app().setSelected((app().nb?.cells ?? []).filter((c) => !before.has(c.id)).map((c) => c.id));
}

export function runCell(id: string): void {
  const cell = app().nb?.cells.find((c) => c.id === id);
  void app().act(cell?.state === 'running' ? api.stop() : api.runCell(id));
}

/** Gives a chart cell its chart. */
export const applyChart = (cellId: string, spec: ChartSpec): Promise<boolean> => app().act(api.setChart(cellId, spec));

/** Adds a chart cell that already shows `spec`. */
export async function addChartCell(spec: ChartSpec): Promise<void> {
  const before = cellIds();
  if (!(await app().act(api.addCell('chart')))) return;
  const cell = fresh(before);
  if (cell) await app().act(api.setChart(cell.id, spec));
}

// ---- Running, history, kernel ----

export const runAll = (): Promise<boolean> => app().act(api.runAll());
export const runStale = (): Promise<boolean> => app().act(api.runStale());
export const stop = (): Promise<boolean> => app().act(api.stop());
export const undo = (): Promise<boolean> => app().act(api.undo());
export const redo = (): Promise<boolean> => app().act(api.redo());

// ---- Getting things out ----

export async function copy(text: string, label: string): Promise<void> {
  app().toast('info', (await copyText(text)) ? `${label} copied` : 'Could not reach the clipboard');
}

/** The rows a view shows, up to the export limit. */
async function fetchForExport(query: TableQuery, total: number) {
  const table = await api.fetchTable({ ...query, offset: 0, limit: EXPORT_LIMIT });
  const cap = total > EXPORT_LIMIT ? ` (first ${formatInt(EXPORT_LIMIT)} rows)` : '';
  return { table, cap };
}

export async function copyTable(name: string, sort: TableQuery['sort'], filters: Filter[], total: number, separator: ',' | '\t'): Promise<void> {
  try {
    const { table, cap } = await fetchForExport({ name, offset: 0, limit: 0, sort, filters }, total);
    await copy(toDelimited(table, separator), `${separator === ',' ? 'CSV' : 'TSV'}${cap}`);
  } catch (err) {
    app().toast('error', errorText(err));
  }
}

export async function copyRow(name: string, row: number, sort: TableQuery['sort'], filters: Filter[]): Promise<void> {
  try {
    const table = await api.fetchTable({ name, offset: row, limit: 1, sort, filters });
    await copy(toDelimited(table, '\t', false), 'Row');
  } catch (err) {
    app().toast('error', errorText(err));
  }
}

export async function exportCsv(name: string, sort: TableQuery['sort'], filters: Filter[], total: number): Promise<void> {
  let path: string | null;
  try {
    path = await saveFile({ title: 'Export CSV', defaultPath: `${name}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] });
  } catch (err) {
    app().toast('error', errorText(err));
    return;
  }
  if (!path) return;
  try {
    const { table, cap } = await fetchForExport({ name, offset: 0, limit: 0, sort, filters }, total);
    await api.writeTextFile(path, toDelimited(table, ','));
    app().toast('info', `Exported ${path.split(/[\\/]/).pop()}${cap}`);
  } catch (err) {
    app().toast('error', errorText(err));
  }
}
