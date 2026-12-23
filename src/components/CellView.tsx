import { useState } from 'react';
import { Play, Square, X } from 'lucide-react';

import { api } from '../lib/ipc';
import { KIND_LABEL, type Cell } from '../lib/types';
import { useApp } from '../store/app';
import { CellOutputs } from './CellOutputs';
import { ChartFigure } from './ChartFigure';
import { CodeEditor } from './CodeEditor';
import { MarkdownView } from './MarkdownView';
import { Glyph, stateText } from './ui';

export function CellView({ cell, index }: { cell: Cell; index: number }) {
  const act = useApp((s) => s.act);
  const nb = useApp((s) => s.nb);
  const editChart = useApp((s) => s.editChart);
  const running = cell.state === 'running';

  const run = () => act(running ? api.stop() : api.runCell(cell.id));
  const runNext = () => {
    void act(api.runCell(cell.id));
    const next = document.querySelector<HTMLElement>(`[data-index="${index + 1}"] .cm-content, [data-index="${index + 1}"] .md-view`);
    next?.focus();
    next?.scrollIntoView({ block: 'nearest' });
  };

  // Hovering a cell shows what it feeds and what feeds it.
  const showRelations = () => {
    const body = document.getElementById('nb-body');
    if (!body || !nb) return;
    const up = new Set<string>();
    const down = new Set<string>();
    const walk = (from: string, forward: boolean, into: Set<string>) => {
      for (const [a, b] of nb.edges) {
        const [src, dst] = forward ? [a, b] : [b, a];
        if (src === from && !into.has(dst)) {
          into.add(dst);
          walk(dst, forward, into);
        }
      }
    };
    walk(cell.id, true, down);
    walk(cell.id, false, up);
    body.classList.add('rel');
    body.querySelectorAll<HTMLElement>('.cell').forEach((el) => {
      const id = el.dataset.id ?? '';
      const tag = el.querySelector('.reltag');
      const related = up.has(id) || down.has(id) || id === cell.id;
      el.classList.toggle('rel', related);
      if (tag) tag.textContent = up.has(id) ? 'feeds this cell' : down.has(id) ? 'depends on this cell' : '';
    });
  };

  const hideRelations = () => {
    const body = document.getElementById('nb-body');
    if (!body) return;
    body.classList.remove('rel');
    body.querySelectorAll<HTMLElement>('.cell.rel').forEach((el) => {
      el.classList.remove('rel');
      const tag = el.querySelector('.reltag');
      if (tag) tag.textContent = '';
    });
  };

  const spec = cell.chart;

  return (
    <article
      className={`cell ${cell.kind} g-${cell.state}`}
      id={`cell-${cell.id}`}
      data-id={cell.id}
      data-index={index}
      onMouseEnter={showRelations}
      onMouseLeave={hideRelations}
    >
      <header className="cellhead">
        <span className={`kind ${cell.kind}`}>{KIND_LABEL[cell.kind]}</span>
        {cell.kind === 'sql' ? <SqlName cell={cell} /> : cell.name ? <span className="cname">{cell.name}</span> : null}
        {cell.kind !== 'markdown' && (
          <span className="st">
            <Glyph state={cell.state} />
            {stateText(cell)}
          </span>
        )}
        {cell.problem && (
          <span className="problem" title={cell.problem}>
            {cell.problem}
          </span>
        )}
        <span className="reltag" />
        <span className="sp" />
        {cell.kind !== 'markdown' && (
          <button className="runbtn" type="button" onClick={run} aria-label={running ? 'Stop' : 'Run cell'} title={running ? 'Stop' : 'Run cell and everything that depends on it (Cmd+Enter)'}>
            {running ? <Square size={12} strokeWidth={2} /> : <Play size={13} strokeWidth={2} />}
          </button>
        )}
        <button className="iconbtn del" type="button" onClick={() => act(api.deleteCell(cell.id))} aria-label="Delete cell" title="Delete cell">
          <X size={13} strokeWidth={1.5} />
        </button>
      </header>

      {cell.error && <div className="cellerror">{cell.error}</div>}

      {cell.kind === 'markdown' ? (
        <MarkdownView cell={cell} />
      ) : cell.kind === 'chart' ? (
        spec && spec.source && spec.x ? (
          <div className="out">
            <ChartFigure spec={spec} height={200} />
            <div className="foot">
              <span className="sp" />
              <button className="link" type="button" onClick={() => editChart(cell.id, spec)}>
                Edit in Explorer
              </button>
            </div>
          </div>
        ) : (
          <div className="out empty-chart">
            <p>This chart has no table yet.</p>
            <button className="btn" type="button" onClick={() => editChart(cell.id, spec ?? undefined)}>
              Build it in the Explorer
            </button>
          </div>
        )
      ) : (
        <CodeEditor cell={cell} onRun={run} onNext={runNext} />
      )}

      <CellOutputs cell={cell} />
    </article>
  );
}

/** The result name of a SQL cell. Click it to rename. */
function SqlName({ cell }: { cell: Cell }) {
  const act = useApp((s) => s.act);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(cell.name);

  const commit = () => {
    setEditing(false);
    const trimmed = value.trim();
    if (trimmed && trimmed !== cell.name) void act(api.setName(cell.id, trimmed));
  };

  if (editing) {
    return (
      <input
        className="cname-input"
        autoFocus
        value={value}
        aria-label="Result name"
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="cname"
      title="Rename the result"
      onClick={() => {
        setValue(cell.name);
        setEditing(true);
      }}
    >
      {cell.name}
    </button>
  );
}
