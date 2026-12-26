// Dev only: a scripted walk through the app that reports what it finds in the terminal.
//
// Start the app with VITE_ANALYZER_PROBE=1, open the sample project, and read the
// "[ui]" lines. It is never part of a production build.

import { assistantSteps } from './agent-probe';
import { api } from '../lib/ipc';
import { assignSeries } from '../lib/series';
import type { CellKind } from '../lib/types';
import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { accountSteps, enterAccount, leaveAccount } from './account-probe';

const errors: string[] = [];
window.addEventListener('error', (e) => errors.push(`${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => errors.push(`unhandled: ${String(e.reason)}`));

const send = (label: string, data: unknown) =>
  api.report(`${label} ${JSON.stringify(data)}`).catch(() => undefined);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, check: () => T | null | undefined | false, timeout = 20000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// VITE_ANALYZER_PROBE_STEPS=run,explorer limits the walk to the named steps.
const only = (import.meta.env.VITE_ANALYZER_PROBE_STEPS ?? '').split(',').filter(Boolean);

/** Runs one part of the walk. A failure is reported and the walk carries on. */
async function step(name: string, run: () => Promise<void>) {
  if (only.length && !only.includes(name)) return;
  try {
    await run();
  } catch (err) {
    await send(`failed:${name}`, String(err));
  }
}

const rect = (el: Element | null) => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
};
const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const byText = (selector: string, label: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find((el) => text(el) === label) ?? null;
const stateOf = (cell: Element) => cell.className.match(/g-(\w+)/)?.[1] ?? '?';
const isRunning = (cell: Element | null | undefined) => stateOf(cell!) === 'running';
const cells = () => Array.from(document.querySelectorAll<HTMLElement>('.cell'));
const order = () => cells().map((c) => c.dataset.id);
const cellInfo = () =>
  cells().map((c) => ({
    id: c.dataset.id,
    kind: c.className.split(' ')[1],
    state: stateOf(c),
    head: text(c.querySelector('.cellhead')),
    outputs: Array.from(c.querySelectorAll('.outs > *')).map((o) => ({
      cls: o.className,
      rows: o.querySelectorAll('tbody tr').length,
      first: Array.from(o.querySelectorAll('tbody tr:first-child td')).map((td) => text(td)),
      text: text(o).slice(0, 100),
    })),
  }));
const panels = () => Array.from(document.querySelectorAll('[data-panel]')).map((p) => ({ id: p.id, rect: rect(p) }));
const sources = () =>
  Array.from(document.querySelectorAll('#panel-sources .sec')).map((s) => ({
    title: text(s.querySelector('.sec-head')),
    items: Array.from(s.querySelectorAll('.row')).map((r) => text(r)),
  }));

/** Types into a field the way a person would, so React sees the change. */
function setValue(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(field, value);
  // React listens for `change` on a select and for `input` on the fields that take text.
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

/** An app-level shortcut, as the window hears it. */
const key = (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

/** The canvas under `selector`, as text, to tell one drawing from another. */
const canvasText = (selector: string) => document.querySelector<HTMLCanvasElement>(selector)?.toDataURL().slice(-200) ?? null;

async function waitForRun() {
  await until(
    'the run to finish',
    () => {
      const settled = cells().filter((c) => ['ok', 'error'].includes(stateOf(c))).length;
      return settled >= 5 && !byText('.topbar .btn', 'Stop');
    },
    60000,
  );
  await sleep(600);
}

// The grid paints its cells, so note what it paints to check the values.
const drawn: string[] = [];
const figText: string[] = [];
const context = CanvasRenderingContext2D.prototype;
const fillText = context.fillText;
context.fillText = function (value, ...rest) {
  if (this.canvas?.closest?.('.grid-wrap')) drawn.push(String(value));
  else if (this.canvas?.closest?.('.fig')) figText.push(String(value));
  return fillText.call(this, value, ...rest);
};

// What reaches the clipboard, whichever route the webview takes.
const copied: string[] = [];
const writeText = navigator.clipboard?.writeText?.bind(navigator.clipboard);
if (writeText) {
  navigator.clipboard.writeText = async (value: string) => {
    copied.push(value);
    return writeText(value);
  };
}
const execCommand = document.execCommand.bind(document);
document.execCommand = (commandId: string, showUI?: boolean, value?: string): boolean => {
  const field = document.activeElement as HTMLTextAreaElement | null;
  if (commandId === 'copy' && field?.value) copied.push(field.value);
  return execCommand(commandId, showUI, value);
};

// How often a chart asks the engine for data.
let chartCalls = 0;
const chartData = api.chartData;
api.chartData = (spec) => {
  chartCalls += 1;
  return chartData(spec);
};

// A hidden window stops answering IPC calls after about 20 idle seconds; a steady ping keeps it awake.
setInterval(() => void send('ping', Date.now()), 5000);

// What the walk hands to the steps that live in modules of their own.
const kit = { step, send, until, sleep, byText, text, rect, setValue, key };

async function main() {
  await enterAccount(kit);
  await until('the notebook to load', () => cells().length >= 6);
  await sleep(500);
  await send('layout', {
    window: [window.innerWidth, window.innerHeight],
    panels: panels(),
    topbar: text(document.querySelector('.topbar')),
    status: text(document.querySelector('.status')),
    density: document.documentElement.dataset.density ?? null,
    editors: document.querySelectorAll('.cell .cm-editor').length,
    ghosts: document.querySelectorAll('.cell .code.ghost').length,
    recent: useApp.getState().recent,
  });
  await send('before-run', cellInfo());

  await step('run', async () => {
    byText('.topbar .btn', 'Run all')?.click();
    await waitForRun();
    await send('after-run', cellInfo());
    await send('sources', sources());
  });

  await step('relations', async () => {
    document.querySelector('#cell-c2')?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await sleep(200);
    await send('relations', cells().map((c) => ({ id: c.dataset.id, related: c.classList.contains('rel'), tag: text(c.querySelector('.reltag')) })));
    document.querySelector('#nb-body')?.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
  });

  await step('explorer', async () => {
    document.querySelector<HTMLElement>('#cell-c2 .outs .link')?.click();
    await until('the grid', () => document.querySelector('.grid-wrap canvas'));
    await sleep(700);
    await send('explorer-table', {
      tabs: Array.from(document.querySelectorAll('.exp-tabs .tab')).map((t) => text(t)),
      foot: text(document.querySelector('.tableview .foot')),
      canvas: rect(document.querySelector('.grid-wrap canvas')),
      columns: Array.from(document.querySelectorAll('.filter-form select:first-child option')).map((o) => text(o)),
      painted: Array.from(new Set(drawn)).slice(0, 24),
    });

    byText('#panel-explorer .seg button', 'Chart')?.click();
    await until('the chart', () => document.querySelector('#panel-explorer .fig canvas'));
    await sleep(500);
    await send('explorer-chart', { canvas: rect(document.querySelector('#panel-explorer .fig canvas')), fields: Array.from(document.querySelectorAll('.builder .field')).map((f) => text(f)) });

    // The same chart, sideways and ordered by value: the categories are drawn largest first.
    figText.length = 0;
    useApp.getState().editChart(null, { source: 'top_regions', mark: 'bar', x: 'region', y: 'revenue', color: null, aggregate: 'none', time_unit: null, title: 'Regions', sort: 'value_desc', horizontal: true, stacked: true });
    await sleep(2000);
    await send('explorer-chart-sideways', { canvas: rect(document.querySelector('#panel-explorer .fig canvas')), fields: Array.from(document.querySelectorAll('.builder .field')).map((f) => text(f)), labels: figText.filter((t) => /^[A-Z][a-z]+$/.test(t)).slice(0, 8) });
    useApp.getState().editChart(null, { source: 'top_regions', mark: 'bar', x: 'region', y: 'revenue', color: null, aggregate: 'none', time_unit: null, title: null, sort: 'none', horizontal: false, stacked: true });

    byText('#panel-explorer .seg button', 'Profile')?.click();
    await until('the profile', () => document.querySelector('.prow'));
    await send('explorer-profile', Array.from(document.querySelectorAll('.prow')).map((r) => text(r)));
    byText('#panel-explorer .seg button', 'Table')?.click();
  });

  await step('chart-int64', async () => {
    // A 64-bit integer column on x: the values are BigInt, which the chart has to turn into numbers.
    useApp.getState().editChart('c6', { source: 'sales_2026', mark: 'bar', x: 'order_id', y: 'amount', color: null, aggregate: 'sum', time_unit: null, title: null, sort: 'none', horizontal: false, stacked: true });
    await sleep(900);
    await send('chart-int64', { canvas: rect(document.querySelector('#panel-explorer .fig canvas')) });
    useApp.getState().editChart(null);
    useApp.getState().setView('table');
  });

  await step('edit', async () => {
    // Editing a cell makes it and everything downstream stale; running stale fixes that.
    // The chart and the Explorer are watched across the re-run: both should update in place.
    const grid = await until('the grid', () => document.querySelector<HTMLCanvasElement>('.grid-wrap canvas'));
    grid.dataset.kept = 'yes';
    const callsBefore = chartCalls;
    const chartBefore = canvasText('#cell-c6 .fig canvas');

    await useApp.getState().act(api.setSource('c2', 'SELECT region, round(sum(amount)) AS revenue\nFROM sales_2026\nGROUP BY 1\nORDER BY 2 DESC\nLIMIT 3'));
    await sleep(500);
    await send('after-edit', { cells: cellInfo().map((c) => ({ id: c.id, state: c.state, head: c.head })), runStale: text(document.querySelector('.topbar .btn.primary')) });
    document.querySelector<HTMLElement>('.topbar .btn.primary')?.click();
    await waitForRun();
    await sleep(500);
    await send('after-rerun', {
      cells: cellInfo().filter((c) => c.id === 'c2' || c.id === 'c4' || c.id === 'c6'),
      chartCalls: [callsBefore, chartCalls],
      cellChartChanged: chartBefore !== canvasText('#cell-c6 .fig canvas'),
      gridKept: document.querySelector<HTMLElement>('.grid-wrap canvas')?.dataset.kept === 'yes',
      foot: text(document.querySelector('.tableview .foot')),
    });
  });

  await step('editor', async () => {
    // An editor mounts when its cell comes near the viewport; one that has not is plain text until it is clicked.
    let area = document.querySelector<HTMLElement>('#cell-c3 .cm-content');
    if (!area) {
      document.querySelector<HTMLElement>('#cell-c3 .code.ghost')?.click();
      area = await until('the editor', () => document.querySelector<HTMLElement>('#cell-c3 .cm-content'));
    }
    area.focus();
    await sleep(200);
    // Put the caret at the end of the code, then type a comment on a new line.
    const range = document.createRange();
    range.selectNodeContents(area);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const typed = document.execCommand('insertText', false, '\n-- typed');
    if (!typed) {
      await send('typed', { supported: false });
      return;
    }
    const stale = await until('the edit to reach the backend', () => document.querySelector('#cell-c3')?.classList.contains('g-stale'), 4000).catch(() => false);
    if (!stale) {
      await send('typed-debug', {
        focused: document.activeElement === area,
        shown: text(area).slice(-30),
        source: useApp.getState().nb?.cells.find((c) => c.id === 'c3')?.source.slice(-30),
        toasts: Array.from(document.querySelectorAll('.toast')).map(text),
      });
      throw new Error('the edit did not reach the backend');
    }
    await send('typed', { code: text(document.querySelector('#cell-c3 .code')).slice(-40), head: text(document.querySelector('#cell-c3 .cellhead')), active: useApp.getState().activeCell });

    // Tab indents the line the caret is on.
    const lastLine = () => Array.from(document.querySelectorAll('#cell-c3 .cm-line')).pop()?.textContent ?? '';
    const before = lastLine();
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
    await sleep(150);
    const after = lastLine();
    await send('tab-indent', { before, after });
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    await until('the keyboard run', () => document.querySelector('#cell-c3')?.classList.contains('g-ok'), 30000);
    await sleep(300);
    await send('keyboard-run', text(document.querySelector('#cell-c3 .cellhead')));

    // Escape leaves the editor for the cell; the arrows then walk the notebook.
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(150);
    const onCell = document.activeElement === document.querySelector('#cell-c3');
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await sleep(150);
    await send('command-mode', { onCell, movedTo: document.activeElement?.closest('.cell')?.getAttribute('data-id') });
  });

  await step('markdown', async () => {
    document.querySelector<HTMLElement>('#cell-c5 .md-view')?.click();
    const editor = await until('the markdown editor', () => document.querySelector<HTMLTextAreaElement>('#cell-c5 textarea'));
    setValue(editor, '## Probe\n\nIt works.');
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    await sleep(300);
    await send('markdown', { rendered: text(document.querySelector('#cell-c5 .md-view')), editing: !!document.querySelector('#cell-c5 textarea') });
  });

  await step('cell-menu', async () => {
    document.querySelector<HTMLElement>('#cell-c2 .cellhead button[aria-label="Cell actions"]')?.click();
    const menu = await until('the cell menu', () => document.querySelector('.menu'));
    await sleep(100);
    await send('cell-menu', { items: Array.from(menu.querySelectorAll('.menu-item')).map(text), focus: text(document.activeElement) });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(100);
    await send('cell-menu-closed', { open: !!document.querySelector('.menu') });
  });

  await step('catalog', async () => {
    // Every result the app makes is a view, and the catalog says how big it is.
    await sleep(300);
    await send('catalog', useApp.getState().catalog.map((c) => ({ name: c.name, kind: c.kind, rows: c.rows })));
  });

  await step('palette', async () => {
    key({ key: 'k', metaKey: true });
    const input = await until('the palette', () => document.querySelector<HTMLInputElement>('.palette-input'));
    setValue(input, 'dark theme');
    await sleep(150);
    await send('palette', { items: Array.from(document.querySelectorAll('.palette-item')).map((el) => `${el.getAttribute('aria-selected')}:${text(el)}`) });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(250);
    await send('palette-ran', { theme: document.documentElement.dataset.theme ?? null, open: !!document.querySelector('.palette') });
    document.querySelector<HTMLElement>('[aria-label="Switch to light theme"]')?.click();
    await sleep(100);
  });

  await step('toast', async () => {
    await useApp.getState().act(api.setName('c2', 'not a name'));
    await sleep(200);
    await send('toast', { toasts: Array.from(document.querySelectorAll('.toast')).map((t) => `${t.className}: ${text(t)}`), status: text(document.querySelector('.status')) });
    document.querySelector<HTMLElement>('.toast .iconbtn')?.click();
    await sleep(100);
    await send('toast-dismissed', { left: document.querySelectorAll('.toast').length });
  });

  await step('undo', async () => {
    const count = () => cells().length;
    const labels = () => [document.querySelector('button[aria-label^="Undo"]')?.getAttribute('aria-label'), document.querySelector('button[aria-label^="Redo"]')?.getAttribute('aria-label')];
    const start = count();
    document.querySelector<HTMLElement>('#cell-c3 .cellhead button[aria-label="Cell actions"]')?.click();
    (await until('the cell menu', () => byText('.menu-item', 'Delete cell'))).click();
    await until('the cell to go', () => count() === start - 1);
    const deleted = { count: count(), labels: labels() };

    key({ key: 'z', metaKey: true });
    await until('the undo', () => count() === start);
    const undone = { count: count(), labels: labels(), state: stateOf(document.querySelector('#cell-c3')!) };
    key({ key: 'z', metaKey: true, shiftKey: true });
    await until('the redo', () => count() === start - 1);
    const redone = { count: count(), labels: labels() };
    key({ key: 'z', metaKey: true });
    await until('the second undo', () => count() === start);
    await send('undo', { start, deleted, undone, redone, end: count() });
  });

  await step('series', async () => {
    // Every category gets a slot of its own, and the ones past the palette share one.
    const three = assignSeries('probe-three', ['north', 'south', 'east']);
    const many = assignSeries('probe-many', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    await send('palette', {
      three: [...three.entries()].sort(),
      nineSize: many.size,
      nineSlots: [...many.values()].sort((a, b) => a - b),
    });
  });

  await step('p0', async () => {
    // Run everything, so the cells have results to lose.
    byText('.topbar .btn', 'Run all')?.click();
    await waitForRun();
    await send('p0-run', { c3: cellInfo().find((c) => c.id === 'c3') });

    // A Python cell that breaks a rule shows the problem the kernel found.
    await useApp.getState().act(api.setSource('c4', 'from polars import *\n'));
    const badge = await until('the problem', () => document.querySelector('#cell-c4 .problem'));
    await send('p0-problem', { problem: text(badge), title: badge.getAttribute('title') });

    // A cell that is deleted and put back has no outputs: the ones it had are gone.
    document.querySelector<HTMLElement>('#cell-c3 .cellhead button[aria-label="Cell actions"]')?.click();
    (await until('the cell menu', () => byText('.menu-item', 'Delete cell'))).click();
    await until('the cell to go', () => !document.querySelector('#cell-c3'));
    key({ key: 'z', metaKey: true });
    await until('the cell to come back', () => document.querySelector('#cell-c3'));
    await sleep(600);
    await send('p0-undo', {
      state: stateOf(document.querySelector('#cell-c3')!),
      outputs: Array.from(document.querySelectorAll('#cell-c3 .outs > *')).map((o) => o.className),
      cached: useApp.getState().outputs['c3'] ?? null,
    });

    // The Python cell is put back as it was, so the steps that follow see the same notebook.
    await useApp.getState().act(api.setSource('c4', 'import polars as pl\n\ntop = sql("SELECT * FROM top_regions")\ntop.head(10)'));
  });

  await step('move', async () => {
    const before = order();
    document.querySelector<HTMLElement>('#cell-c1 .cm-content')?.focus();
    await sleep(100);
    key({ key: 'ArrowDown', altKey: true });
    await sleep(400);
    const afterKey = order();
    key({ key: 'ArrowUp', altKey: true });
    await sleep(400);
    const back = order();

    // Drag the first cell to just below the second, away from the edges where the notebook scrolls by itself.
    const grip = document.querySelector<HTMLElement>('#cell-c1 .grip')!;
    const target = document.querySelector<HTMLElement>('#cell-c2')!.getBoundingClientRect();
    grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientY: 120 }));
    const geometry = cells().map((c) => [c.dataset.id, Math.round(c.getBoundingClientRect().top), Math.round(c.getBoundingClientRect().bottom)]);
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientY: target.bottom - 2 }));
    await sleep(150);
    const line = rect(document.querySelector('.dropline'));
    const dragging = document.querySelector('.cell.dragging')?.getAttribute('data-id');
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientY: target.bottom - 2 }));
    const atOnce = order();
    await sleep(500);
    const afterDrag = order();
    const stored = useApp.getState().nb?.cells.map((c) => c.id);
    await useApp.getState().act(api.moveCell('c1', 0));
    await sleep(300);
    await send('move', { before, afterKey, back, geometry, pointerY: Math.round(target.bottom - 2), dragging, line, atOnce, afterDrag, stored, end: order() });
  });

  await step('copy', async () => {
    document.querySelector<HTMLElement>('#panel-explorer button[aria-label="Copy and export"]')?.click();
    (await until('the copy menu', () => byText('.menu-item', 'Copy query as SQL'))).click();
    await until('the copied query', () => copied.length > 0, 5000);
    await send('copy', { text: copied[copied.length - 1] });

    document.querySelector<HTMLElement>('#panel-explorer button[aria-label="Filter rows"]')?.click();
    await until('the filter panel', () => document.querySelector('.filter-pop'));
    await sleep(100);
    await send('filter', { panel: rect(document.querySelector('.filter-pop')), toolbar: rect(document.querySelector('.toolbar')), focus: document.activeElement?.getAttribute('aria-label') });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(100);
    await send('filter-closed', { open: !!document.querySelector('.filter-pop') });

    await until('the grid', () => document.querySelector('.grid-wrap canvas'));
    const scroller = document.querySelector<HTMLElement>('.grid-wrap .dvn-scroller')!;
    const box = scroller.getBoundingClientRect();
    scroller.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 120, clientY: box.top + 14, button: 2 }));
    const columnMenu = await until('the column menu', () => document.querySelector('[aria-label="Table actions"]'), 5000);
    await sleep(100);
    await send('column-menu', { items: Array.from(columnMenu.querySelectorAll('.menu-item')).map(text) });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(100);
    await send('column-menu-closed', { open: !!document.querySelector('[aria-label="Table actions"]') });

    scroller.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 120, clientY: box.top + 50, button: 2 }));
    const cellMenu = await until('the cell menu', () => document.querySelector('[aria-label="Table actions"]'), 5000);
    await sleep(100);
    await send('cell-menu', { items: Array.from(cellMenu.querySelectorAll('.menu-item')).map(text) });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(100);

    byText('#panel-explorer .seg button', 'Profile')?.click();
    const topValue = await until('a common value', () => document.querySelector<HTMLElement>('#panel-explorer .topval'));
    const label = text(topValue);
    topValue.click();
    await until('the filtered table', () => document.querySelector('.toolbar .chip'));
    await sleep(200);
    await send('profile-filter', { label, chip: text(document.querySelector('.toolbar .chip')), foot: text(document.querySelector('.tableview .foot')) });
    document.querySelector<HTMLElement>('.toolbar .chip button')?.click();
    await sleep(200);
    await send('profile-filter-removed', { chips: document.querySelectorAll('.toolbar .chip').length });

    copied.length = 0;
    document.querySelector<HTMLElement>('#panel-explorer button[aria-label="Copy and export"]')?.click();
    (await until('the copy menu', () => byText('.menu-item', 'Copy all as TSV'))).click();
    await until('the copied rows', () => copied.length > 0, 8000);
    await send('copy-tsv', { lines: copied[copied.length - 1].split('\n').length, head: copied[copied.length - 1].split('\n').slice(0, 2) });
  });

  await step('find', async () => {
    key({ key: 'f', metaKey: true });
    const input = await until('the find box', () => document.querySelector<HTMLInputElement>('.findbar input'));
    setValue(input, 'sales');
    await sleep(200);
    const count = text(document.querySelector('.find-count'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(200);
    await send('find', { count, next: text(document.querySelector('.find-count')), focusStays: document.activeElement === input });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(100);
    await send('find-closed', { open: !!document.querySelector('.findbar') });
  });

  await step('shortcuts', async () => {
    key({ key: '/', metaKey: true });
    const sheet = await until('the shortcut sheet', () => document.querySelector('.sheet'), 5000);
    await sleep(100);
    await send('shortcuts', { title: text(sheet.querySelector('h2')), rows: sheet.querySelectorAll('dl div').length });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(100);
    await send('shortcuts-closed', { open: !!document.querySelector('.sheet') });
  });

  await step('multiselect', async () => {
    const start = order();
    document.querySelector<HTMLElement>('#cell-c1')?.focus();
    await sleep(100);
    for (let i = 0; i < 2; i++) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }));
      await sleep(150);
    }
    const selected = document.querySelectorAll('.cell.selected').length;
    const bar = text(document.querySelector('.bulkbar'));
    document.querySelector<HTMLElement>('.bulkbar button[aria-label="Move down"]')?.click();
    await sleep(500);
    const moved = order();
    key({ key: 'z', metaKey: true });
    await sleep(500);
    await send('multiselect', { selected, bar, moved, undone: order(), start });
    useApp.getState().setSelected([]);
  });

  await step('add-above', async () => {
    const before = cells().length;
    await useApp.getState().act(api.addCell('sql', { before: 'c1' }));
    await sleep(300);
    await send('add-above', { first: cells()[0]?.dataset.id, count: cells().length - before });
    await useApp.getState().act(api.deleteCell(cells()[0].dataset.id!));
  });

  await step('focus-pane', async () => {
    key({ key: '1', metaKey: true });
    await sleep(300);
    const onSearch = document.activeElement === document.querySelector('.src-search input');
    key({ key: '3', metaKey: true });
    await sleep(300);
    await send('focus-pane', { onSearch, onExplorer: !!document.activeElement?.closest('#panel-explorer') });
  });

  await step('sources', async () => {
    const input = document.querySelector<HTMLInputElement>('.src-search input')!;
    input.focus();
    setValue(input, 'monthly');
    await sleep(150);
    await send('sources-search', { sections: Array.from(document.querySelectorAll('#panel-sources .sec')).map((s) => `${text(s.querySelector('.sec-head'))} open=${s.querySelector('.sec-head')?.getAttribute('aria-expanded')} rows=${s.querySelectorAll('.row').length}`) });
    setValue(input, '');
    await sleep(100);

    document.querySelector<HTMLElement>('#panel-sources .colhead .iconbtn')?.click();
    await until('the sources rail', () => document.querySelector('#panel-sources .rail'));
    const railButtons = Array.from(document.querySelectorAll('#panel-sources .rail button')).map((b) => b.getAttribute('aria-label'));
    document.querySelector<HTMLElement>('#panel-sources .rail button[aria-label="Show Catalog"]')?.click();
    await until('the sources pane', () => document.querySelector('#sec-catalog .row'));
    await sleep(300);
    await send('sources-rail', { railButtons, catalogOpen: document.querySelector('#sec-catalog .sec-head')?.getAttribute('aria-expanded'), rows: document.querySelectorAll('#sec-catalog .row').length, firstRow: text(document.querySelector('#sec-catalog .row')) });

    const count = cells().length;
    document.querySelector<HTMLElement>('#sec-catalog .row-menu')?.click();
    (await until('the row menu', () => byText('.menu-item', 'Query'))).click();
    await until('the new query cell', () => cells().length === count + 1);
    await sleep(400);
    const added = cells()[cells().length - 1];
    await send('sources-query', { id: added.dataset.id, code: text(added.querySelector('.code')), head: text(added.querySelector('.cellhead')) });
    await useApp.getState().act(api.deleteCell(added.dataset.id!));
  });

  await step('file-view', async () => {
    document.querySelector<HTMLElement>('#sec-files .row-main')?.click();
    await until('the file as a table', () => Array.from(document.querySelectorAll('.exp-tabs .tab')).some((t) => text(t) === 'sales'));
    await until('the grid', () => document.querySelector('.grid-wrap canvas'));
    await sleep(600);
    await send('file-view', { tabs: Array.from(document.querySelectorAll('.exp-tabs .tab')).map(text), foot: text(document.querySelector('.tableview .foot')) });
    useApp.getState().unpin('sales');
    useApp.getState().selectPin('sales_2026');
  });

  await step('connection-form', async () => {
    const head = document.querySelector<HTMLElement>('#sec-connections .sec-head');
    if (head?.getAttribute('aria-expanded') === 'false') head.click();
    const button = await until('the add button', () => byText('#sec-connections .btn', 'Add connection'), 5000).catch(() => null);
    if (!button) {
      await send('connection-form-missing', { expanded: head?.getAttribute('aria-expanded'), sections: Array.from(document.querySelectorAll('#panel-sources .sec-head')).map(text) });
      return;
    }
    button.click();
    const form = await until('the connection form', () => document.querySelector('form.dialog'), 5000);
    await sleep(100);
    const fields = () => Array.from(form.querySelectorAll('.field > span:first-child')).map(text);
    const fileFields = fields();
    setValue(form.querySelector('select')!, 'postgres');
    await sleep(100);
    await send('connection-form', { title: text(form.querySelector('h2')), fileFields, postgresFields: fields() });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(100);
    await send('connection-form-closed', { open: !!document.querySelector('form.dialog') });
  });

  await step('window', async () => {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await send('window', { platform: document.documentElement.dataset.platform ?? null, title: await getCurrentWindow().title(), brand: rect(document.querySelector('.brand')) });
  });

  await step('dirty-close', async () => {
    const tab = document.querySelector<HTMLElement>('.nbtab.on')!;
    const dirty = text(tab);
    tab.querySelector<HTMLElement>('.tabclose')?.click();
    const dialog = await until('the save dialog', () => document.querySelector('.dialog'));
    await sleep(100);
    await send('dirty-close', { dirty, title: text(dialog.querySelector('h2')), actions: Array.from(dialog.querySelectorAll('button')).map(text), focus: text(document.activeElement) });
    byText('.dialog .btn', 'Cancel')?.click();
    await sleep(150);
    await send('dirty-close-cancelled', { tabs: document.querySelectorAll('.nbtab').length, dialog: !!document.querySelector('.dialog') });
  });

  await step('quit-guard', async () => {
    // What the backend sends when the window is asked to close with unsaved work in it.
    const { emit } = await import('@tauri-apps/api/event');
    await emit('app://quit-requested');
    const dialog = await until('the quit dialog', () => document.querySelector('.dialog'), 5000);
    await sleep(100);
    await send('quit-guard', { title: text(dialog.querySelector('h2')), body: text(dialog.querySelector('p')), actions: Array.from(dialog.querySelectorAll('button')).map(text) });
    byText('.dialog .btn', 'Cancel')?.click();
    await sleep(150);
    await send('quit-guard-cancelled', { dialog: !!document.querySelector('.dialog') });
  });

  await step('collapse', async () => {
    document.querySelector<HTMLElement>('#panel-sources .colhead .iconbtn')?.click();
    await until('the sources rail', () => document.querySelector('#panel-sources .rail'));
    await sleep(400);
    await send('collapsed-left', panels());
    document.querySelector<HTMLElement>('#panel-sources .rail button')?.click();
    await until('the sources pane', () => document.querySelector('#panel-sources .sec'));
    await sleep(400);
    await send('expanded-left', panels());
  });

  await step('stop', async () => {
    // A long query and a long loop, each interrupted from the top bar.
    const slow: [CellKind, string][] = [
      ['sql', 'SELECT count(*) FROM range(2000000000) t1(i), range(1000) t2(j)'],
      ['python', 'import time\nfor _ in range(600):\n    time.sleep(0.1)\n'],
    ];
    for (const [kind, source] of slow) {
      const view = await api.addCell(kind);
      useApp.getState().apply(view);
      const id = view.cells[view.cells.length - 1].id;
      const cell = () => document.querySelector(`#cell-${id}`);
      await useApp.getState().act(api.setSource(id, source));
      (await until(`the ${kind} cell's run button`, () => document.querySelector<HTMLElement>(`#cell-${id} .runbtn`))).click();
      await until(`the ${kind} cell to start`, () => isRunning(cell()));
      await sleep(600);
      byText('.topbar .btn', 'Stop')?.click();
      await until(`the ${kind} cell to stop`, () => !isRunning(cell()), 30000);
      await sleep(300);
      await send(`stop-${kind}`, { head: text(cell()?.querySelector('.cellhead') ?? null), error: text(cell()?.querySelector('.cellerror') ?? null), status: text(document.querySelector('.status')) });
    }
  });

  await step('agent', async () => {
    // The assistant pane, its status, and the help button in a cell header.
    const pane = document.querySelector<HTMLElement>('#panel-assistant');
    const status = text(pane?.querySelector('.agentstate') ?? null);
    await send('agent-status', { status, state: useAgent.getState().status?.state ?? null });

    const askButton = document.querySelector<HTMLElement>('#cell-c1 button[aria-label="Ask about this cell"]');
    await send('agent-button', { found: !!askButton });
    askButton?.click();
    await sleep(200);
    const chip = pane?.querySelector('.chips.attached .chip');
    await send('agent-ask', {
      chip: text(chip ?? null),
      draft: useAgent.getState().draft,
      attached: useAgent.getState().attached.map((a) => a.label),
      focused: document.activeElement?.tagName,
    });

    // The chip comes off again.
    const remove = pane?.querySelector<HTMLElement>('.chips.attached .chip button');
    remove?.click();
    await sleep(150);
    await send('agent-detach', { attached: useAgent.getState().attached.length });
  });

  await step('agent-turn', async () => {
    // A whole turn: the message goes out, the assistant calls a tool, and the
    // answer comes back as text.
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    if (!textarea) {
      await send('agent-turn', { error: 'no composer' });
      return;
    }
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, 'What is in the sales table?');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await send('agent-turn', {
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, text: m.text })),
      tools: useAgent.getState().tools.map((t) => t.name),
    });
  });

  await step('agent-write', async () => {
    // The assistant asks to add a cell. Nothing happens until the user says yes.
    const before = useApp.getState().nb?.cells.length ?? 0;
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    if (!textarea) {
      await send('agent-write', { error: 'no composer' });
      return;
    }
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, 'Add a cell that selects one.');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    const card = await until('the approval', () => document.querySelector('#panel-assistant .approval'), 20000);
    await send('agent-approval', { card: text(card) });
    const during = useApp.getState().nb?.cells.length ?? 0;

    byText('#panel-assistant .approval-actions .btn', 'Do it')?.click();
    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await sleep(300);
    const after = useApp.getState().nb?.cells.length ?? 0;
    await send('agent-write', {
      before,
      during,
      after,
      lastCell: useApp.getState().nb?.cells[after - 1]?.source ?? null,
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, text: m.text })),
    });
  });

  await step('agent-refuse', async () => {
    // The same again, but the user says no. Nothing should change.
    const before = useApp.getState().nb?.cells.length ?? 0;
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea!, 'Add another cell.');
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    await until('the approval', () => document.querySelector('#panel-assistant .approval'), 20000);
    byText('#panel-assistant .approval-actions .btn', "Don't do it")?.click();
    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await sleep(300);
    const after = useApp.getState().nb?.cells.length ?? 0;
    await send('agent-refuse', {
      before,
      after,
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, text: m.text })),
    });
  });

  await step('agent-run', async () => {
    // The assistant asks to run a cell, and waits for the run to finish.
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea!, 'Run the first cell.');
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    await until('the approval', () => document.querySelector('#panel-assistant .approval'), 20000);
    byText('#panel-assistant .approval-actions .btn', 'Do it')?.click();
    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 30000);
    await sleep(400);
    const cell = useApp.getState().nb?.cells[0];
    await send('agent-run', {
      state: cell?.state,
      head: text(cell ? document.querySelector('#cell-c1 .cellhead') : null),
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, text: m.text })),
    });
  });

  await step('agent-chart', async () => {
    // The assistant adds a chart. The cell has to draw, not just exist.
    const before = useApp.getState().nb?.cells.length ?? 0;
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea!, 'Chart sales by region.');
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    const card = await until('the approval', () => document.querySelector('#panel-assistant .approval'), 20000);
    await send('agent-chart-approval', { card: text(card) });
    byText('#panel-assistant .approval-actions .btn', 'Do it')?.click();
    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await sleep(600);

    const after = useApp.getState().nb?.cells.length ?? 0;
    const chartCell = useApp.getState().nb?.cells[after - 1];
    const figure = document.querySelector('#cell-' + (chartCell?.id ?? '') + ' .fig');
    await send('agent-chart', {
      before,
      after,
      kind: chartCell?.kind,
      chart: chartCell?.chart ?? null,
      drew: !!figure,
      canvas: !!figure?.querySelector('canvas'),
      error: text(figure?.parentElement?.querySelector('.error-text') ?? null),
    });

    // Re-run the cell the chart reads, and see the chart follow it.
    await useApp.getState().act(api.runCell('c1'));
    await until('the run to finish', () => !useApp.getState().nb?.running, 20000);
    await sleep(800);
    const cell = useApp.getState().nb?.cells[after - 1];
    await send('agent-chart-rerun', {
      state: cell?.state,
      drew: !!document.querySelector('#cell-' + (cell?.id ?? '') + ' .fig canvas'),
    });
  });

  await step('agent-chart-bad', async () => {
    // A chart that names a column the table does not have is refused, and the
    // assistant is told what the columns are.
    const before = useApp.getState().nb?.cells.length ?? 0;
    const textarea = document.querySelector<HTMLTextAreaElement>('#panel-assistant textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea!, 'Chart sales by revenu.');
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    document.querySelector<HTMLElement>('#panel-assistant .composer .btn.primary')?.click();

    await until('the approval', () => document.querySelector('#panel-assistant .approval'), 20000);
    byText('#panel-assistant .approval-actions .btn', 'Do it')?.click();
    await until('the answer', () => {
      const messages = useAgent.getState().messages;
      const last = messages[messages.length - 1];
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await sleep(400);
    await send('agent-chart-bad', {
      before,
      after: useApp.getState().nb?.cells.length ?? 0,
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, text: m.text })),
    });
  });

  // The assistant's newer parts: pointing with @, a question, steering, conversations.
  await assistantSteps({ step, send, until, sleep, byText, text, setValue });

  await step('theme', async () => {
    document.querySelector<HTMLElement>('[aria-label="Switch to dark theme"]')?.click();
    await sleep(300);
    await send('theme', { theme: document.documentElement.dataset.theme, page: getComputedStyle(document.documentElement).getPropertyValue('--page').trim() });
    document.querySelector<HTMLElement>('[aria-label="Switch to light theme"]')?.click();
  });

  await accountSteps(kit);
}

main()
  .catch((err) => send('failed', String(err?.stack ?? err)))
  .finally(async () => {
    await leaveAccount().catch((err) => send('failed:leave', String(err)));
    await send('errors', errors);
  });
