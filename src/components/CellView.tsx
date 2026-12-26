import { memo, useState } from 'react';
import { ChevronDown, ChevronRight, CircleQuestionMark, GripVertical, MoreHorizontal, Play, Square } from 'lucide-react';

import * as actions from '../lib/actions';
import { ask, cellAttachment, cellQuestion } from '../lib/ask';
import { enterCell, focusCellAt } from '../lib/cells';
import { api } from '../lib/ipc';
import { KIND_LABEL, type Cell } from '../lib/types';
import { useApp, useOutputs } from '../store/app';
import { CellOutputs } from './CellOutputs';
import { ChartFigure } from './ChartFigure';
import { LazyEditor } from './CodeEditor';
import { MarkdownView } from './MarkdownView';
import { Menu, type MenuItem } from './Menu';
import { Glyph, stateText } from './ui';

interface Props {
  cell: Cell;
  index: number;
  dragging: boolean;
  onDragStart: (id: string, event: React.PointerEvent) => void;
}

function CellViewImpl({ cell, index, dragging, onDragStart }: Props) {
  const act = useApp((s) => s.act);
  const count = useApp((s) => s.nb?.cells.length ?? 0);
  const active = useApp((s) => s.activeCell === cell.id);
  const selected = useApp((s) => s.selected.includes(cell.id));
  const setActiveCell = useApp((s) => s.setActiveCell);
  const editChart = useApp((s) => s.editChart);
  const outputs = useOutputs(cell.id);
  const [renaming, setRenaming] = useState(false);
  const [showOutput, setShowOutput] = useState(true);
  const running = cell.state === 'running';
  const spec = cell.chart;
  const last = count - 1;

  const run = () => actions.runCell(cell.id);
  const runNext = () => {
    void act(api.runCell(cell.id));
    focusCellAt(index + 1);
  };

  // Hovering a cell shows what it feeds and what feeds it.
  const showRelations = () => {
    const body = document.getElementById('nb-body');
    const edges = useApp.getState().nb?.edges;
    if (!body || !edges) return;
    const up = new Set<string>();
    const down = new Set<string>();
    const walk = (from: string, forward: boolean, into: Set<string>) => {
      for (const [a, b] of edges) {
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

  // With focus on the cell rather than in its editor, the arrows walk the notebook,
  // and with Shift they pick the cells they pass.
  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (step) {
      e.preventDefault();
      const next = useApp.getState().nb?.cells[index + step];
      if (e.shiftKey && next) useApp.getState().selectRange(useApp.getState().anchor ?? cell.id, next.id);
      focusCellAt(index + step, 'cell', false);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      enterCell(e.currentTarget);
    } else if (e.key === 'Escape') {
      useApp.getState().setSelected([]);
    }
  };

  // Shift or Cmd on the header picks cells; any other click just works in the cell.
  const onHeaderMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !(e.shiftKey || e.metaKey || e.ctrlKey) || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const s = useApp.getState();
    if (e.shiftKey) s.selectRange(s.anchor ?? cell.id, cell.id);
    else {
      s.toggleSelected(cell.id);
      s.setAnchor(cell.id);
    }
  };

  // Working in a cell that is not picked ends the selection.
  const onFocus = () => {
    const s = useApp.getState();
    setActiveCell(cell.id);
    if (!s.selected.includes(cell.id)) {
      s.setSelected([]);
      s.setAnchor(cell.id);
    }
  };

  const items: MenuItem[] = [];
  if (cell.kind !== 'markdown') {
    items.push(
      { label: running ? 'Stop' : 'Run cell', shortcut: '⌘↵', onSelect: run },
      { label: 'Run and move to next', shortcut: '⇧↵', disabled: running, onSelect: runNext },
    );
  }
  items.push(
    { label: 'Move up', shortcut: '⌥↑', disabled: index === 0, onSelect: () => actions.moveCellBy(cell.id, -1) },
    { label: 'Move down', shortcut: '⌥↓', disabled: index === last, onSelect: () => actions.moveCellBy(cell.id, 1) },
    { label: 'Duplicate', onSelect: () => void actions.duplicateCell(cell.id) },
  );
  if (cell.kind === 'sql') items.push({ label: 'Rename result', onSelect: () => setRenaming(true) });
  if (cell.kind === 'chart' && spec) items.push({ label: 'Edit in Explorer', onSelect: () => editChart(cell.id, spec) });
  items.push(
    { label: 'Copy source', onSelect: () => void actions.copy(cell.source, 'Source') },
    { label: 'Delete cell', danger: true, onSelect: () => void actions.deleteCell(cell.id) },
  );

  return (
    <article
      className={`cell ${cell.kind} g-${cell.state} ${active ? 'active' : ''} ${selected ? 'selected' : ''} ${dragging ? 'dragging' : ''}`}
      id={`cell-${cell.id}`}
      data-id={cell.id}
      data-index={index}
      tabIndex={-1}
      onMouseEnter={showRelations}
      onMouseLeave={hideRelations}
      onKeyDown={onKeyDown}
      onFocusCapture={onFocus}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setActiveCell(null);
      }}
    >
      <header className="cellhead" onMouseDown={onHeaderMouseDown}>
        <span className={`kind ${cell.kind}`}>{KIND_LABEL[cell.kind]}</span>
        {cell.kind === 'sql' ? <SqlName cell={cell} renaming={renaming} setRenaming={setRenaming} /> : cell.name ? <span className="cname">{cell.name}</span> : null}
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
        {outputs.length > 0 && (
          <button className="iconbtn hover-only" type="button" aria-expanded={showOutput} aria-label={showOutput ? 'Hide output' : 'Show output'} title={showOutput ? 'Hide output' : 'Show output'} onClick={() => setShowOutput((was) => !was)}>
            {showOutput ? <ChevronDown size={13} strokeWidth={1.5} /> : <ChevronRight size={13} strokeWidth={1.5} />}
          </button>
        )}
        {cell.kind !== 'markdown' && (
          <button className="runbtn" type="button" onClick={run} aria-label={running ? 'Stop' : 'Run cell'} title={running ? 'Stop' : 'Run cell and everything that depends on it (Cmd+Enter)'}>
            {running ? <Square size={12} strokeWidth={2} /> : <Play size={13} strokeWidth={2} />}
          </button>
        )}
        <button
          className="iconbtn hover-only"
          type="button"
          aria-label="Ask about this cell"
          title="Ask about this cell"
          onClick={() => ask(cellAttachment(cell, index), cellQuestion(cell))}
        >
          <CircleQuestionMark size={13} strokeWidth={1.5} />
        </button>
        <button className="iconbtn hover-only grip" type="button" tabIndex={-1} aria-label="Drag to reorder" title="Drag to reorder" onPointerDown={(e) => onDragStart(cell.id, e)}>
          <GripVertical size={13} strokeWidth={1.5} />
        </button>
        <Menu label="Cell actions" triggerClassName="iconbtn hover-only" trigger={<MoreHorizontal size={14} strokeWidth={1.5} />} items={items} />
      </header>

      {cell.error && (
        <div className="cellerror">
          <span>{cell.error}</span>
          <button className="link" type="button" onClick={() => ask(cellAttachment(cell, index), 'How do I fix this?')}>
            Ask about this error
          </button>
        </div>
      )}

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
        <LazyEditor cell={cell} onRun={run} onNext={runNext} />
      )}

      {showOutput && <CellOutputs cell={cell} outputs={outputs} />}
    </article>
  );
}

/** Whether a cell's own data is the same, though it arrived in a new snapshot. */
function sameCell(a: Cell, b: Cell): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.source === b.source &&
    a.state === b.state &&
    a.reason === b.reason &&
    a.problem === b.problem &&
    a.error === b.error &&
    a.duration_ms === b.duration_ms &&
    a.outputs_rev === b.outputs_rev &&
    (a.chart === b.chart || JSON.stringify(a.chart) === JSON.stringify(b.chart))
  );
}

/** A cell re-renders when its own data changes, not whenever the notebook does. */
export const CellView = memo(CellViewImpl, (a, b) => a.index === b.index && a.dragging === b.dragging && a.onDragStart === b.onDragStart && sameCell(a.cell, b.cell));

/** The result name of a SQL cell. Click it to rename. */
function SqlName({ cell, renaming, setRenaming }: { cell: Cell; renaming: boolean; setRenaming: (editing: boolean) => void }) {
  const act = useApp((s) => s.act);
  const [value, setValue] = useState(cell.name);

  const commit = () => {
    setRenaming(false);
    const trimmed = value.trim();
    if (trimmed && trimmed !== cell.name) void act(api.setName(cell.id, trimmed));
  };

  if (renaming) {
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
          if (e.key === 'Escape') setRenaming(false);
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
        setRenaming(true);
      }}
    >
      {cell.name}
    </button>
  );
}
