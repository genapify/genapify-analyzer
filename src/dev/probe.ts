// Dev only: a scripted walk through the app that reports what it finds in the terminal.
//
// Start the app with VITE_ANALYZER_PROBE=1, open the sample project, and read the
// "[ui]" lines. It is never part of a production build.

import { api } from '../lib/ipc';
import type { CellKind } from '../lib/types';
import { useApp } from '../store/app';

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

/** Runs one part of the walk. A failure is reported and the walk carries on. */
async function step(name: string, run: () => Promise<void>) {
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
const cells = () => Array.from(document.querySelectorAll<HTMLElement>('.cell'));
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
    title: text(s.querySelector('h3')),
    items: Array.from(s.querySelectorAll('.row')).map((r) => text(r)),
  }));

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
const context = CanvasRenderingContext2D.prototype;
const fillText = context.fillText;
context.fillText = function (value, ...rest) {
  if (this.canvas?.closest?.('.grid-wrap')) drawn.push(String(value));
  return fillText.call(this, value, ...rest);
};

// A hidden window stops answering IPC calls after about 20 idle seconds; a steady ping keeps it awake.
setInterval(() => void send('ping', Date.now()), 5000);

async function main() {
  await until('the notebook to load', () => cells().length >= 6);
  await sleep(500);
  await send('layout', {
    window: [window.innerWidth, window.innerHeight],
    panels: panels(),
    topbar: text(document.querySelector('.topbar')),
    status: text(document.querySelector('.status')),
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
      columns: Array.from(document.querySelectorAll('.filterbar select:first-child option')).map((o) => text(o)),
      painted: Array.from(new Set(drawn)).slice(0, 24),
    });

    byText('#panel-explorer .seg button', 'Chart')?.click();
    await until('the chart', () => document.querySelector('#panel-explorer .fig canvas'));
    await sleep(500);
    await send('explorer-chart', { canvas: rect(document.querySelector('#panel-explorer .fig canvas')), fields: Array.from(document.querySelectorAll('.builder .field')).map((f) => text(f)) });

    byText('#panel-explorer .seg button', 'Profile')?.click();
    await until('the profile', () => document.querySelector('.prow'));
    await send('explorer-profile', Array.from(document.querySelectorAll('.prow')).map((r) => text(r)));
    byText('#panel-explorer .seg button', 'Table')?.click();
  });

  await step('chart-int64', async () => {
    // A 64-bit integer column on x: the values are BigInt, which the chart has to turn into numbers.
    useApp.getState().editChart('c6', { source: 'sales_2026', mark: 'bar', x: 'order_id', y: 'amount', color: null, aggregate: 'sum', time_unit: null, title: null });
    await until('the chart over an integer column', () => document.querySelector('#panel-explorer .fig canvas'));
    await sleep(500);
    await send('chart-int64', { canvas: rect(document.querySelector('#panel-explorer .fig canvas')) });
    useApp.getState().editChart(null);
    useApp.getState().setView('table');
  });

  await step('edit', async () => {
    // Editing a cell makes it and everything downstream stale; running stale fixes that.
    await useApp.getState().act(api.setSource('c2', 'SELECT region, round(sum(amount)) AS revenue\nFROM sales_2026\nGROUP BY 1\nORDER BY 2 DESC\nLIMIT 3'));
    await sleep(500);
    await send('after-edit', { cells: cellInfo().map((c) => ({ id: c.id, state: c.state, head: c.head })), runStale: text(document.querySelector('.topbar .btn.primary')) });
    document.querySelector<HTMLElement>('.topbar .btn.primary')?.click();
    await waitForRun();
    await send('after-rerun', cellInfo().filter((c) => c.id === 'c2' || c.id === 'c4' || c.id === 'c6'));
  });

  await step('editor', async () => {
    const area = document.querySelector<HTMLElement>('#cell-c3 .cm-content');
    if (!area) throw new Error('no editor');
    area.focus();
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
    await until('the edit to reach the backend', () => document.querySelector('#cell-c3')?.classList.contains('g-stale'));
    await send('typed', { code: text(document.querySelector('#cell-c3 .code')).slice(-40), head: text(document.querySelector('#cell-c3 .cellhead')) });
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    await until('the keyboard run', () => document.querySelector('#cell-c3')?.classList.contains('g-ok'), 30000);
    await sleep(300);
    await send('keyboard-run', text(document.querySelector('#cell-c3 .cellhead')));
  });

  await step('markdown', async () => {
    document.querySelector<HTMLElement>('#cell-c5 .md-view')?.click();
    const editor = await until('the markdown editor', () => document.querySelector<HTMLTextAreaElement>('#cell-c5 textarea'));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '## Probe\n\nIt works.');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.blur();
    await sleep(300);
    await send('markdown', text(document.querySelector('#cell-c5 .md-view')));
  });

  await step('collapse', async () => {
    document.querySelector<HTMLElement>('#panel-sources .iconbtn')?.click();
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
      document.querySelector<HTMLElement>(`#cell-${id} .runbtn`)?.click();
      await until(`the ${kind} cell to start`, () => cell()?.classList.contains('g-run'));
      await sleep(600);
      byText('.topbar .btn', 'Stop')?.click();
      await until(`the ${kind} cell to stop`, () => !cell()?.classList.contains('g-run'), 30000);
      await sleep(300);
      await send(`stop-${kind}`, { head: text(cell()?.querySelector('.cellhead') ?? null), error: text(cell()?.querySelector('.cellerror') ?? null) });
    }
  });

  await step('density-theme', async () => {
    byText('.topbar .seg button', 'Comfortable')?.click();
    await sleep(300);
    await send('comfortable', { density: document.documentElement.dataset.density, rowHeight: rect(document.querySelector('#panel-sources .row'))?.[3] });
    byText('.topbar .seg button', 'Compact')?.click();
    document.querySelector<HTMLElement>('.topbar .btn.icon')?.click();
    await sleep(300);
    await send('theme', { theme: document.documentElement.dataset.theme, page: getComputedStyle(document.documentElement).getPropertyValue('--page').trim() });
    document.querySelector<HTMLElement>('.topbar .btn.icon')?.click();
  });
}

main()
  .catch((err) => send('failed', String(err?.stack ?? err)))
  .finally(() => send('errors', errors));
