import { Fragment, useState } from 'react';
import { Plus, X } from 'lucide-react';

import { api } from '../lib/ipc';
import { emptyChart, KIND_LABEL, type CellKind } from '../lib/types';
import { useApp } from '../store/app';
import { CellView } from './CellView';

const KINDS: CellKind[] = ['sql', 'python', 'markdown', 'chart'];

export function NotebookPane() {
  const nb = useApp((s) => s.nb);
  const act = useApp((s) => s.act);
  const [name, setName] = useState<string | null>(null);

  if (!nb) return null;

  const create = () => {
    const trimmed = (name ?? '').trim();
    setName(null);
    if (trimmed) void act(api.createNotebook(trimmed));
  };

  return (
    <div className="pane">
      <div className="nbtabs" role="tablist" aria-label="Open notebooks">
        {nb.tabs.map((tab, i) => (
          <div
            key={tab.path ?? tab.name}
            role="tab"
            tabIndex={0}
            aria-selected={i === nb.active}
            className={`nbtab ${i === nb.active ? 'on' : ''}`}
            onClick={() => act(api.activateNotebook(i))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void act(api.activateNotebook(i));
              }
            }}
          >
            <span>
              {tab.name}
              {tab.dirty ? ' •' : ''}
            </span>
            <button
              type="button"
              className="tabclose"
              aria-label={`Close ${tab.name}`}
              onClick={(e) => {
                e.stopPropagation();
                void act(api.closeNotebook(i));
              }}
            >
              <X size={11} strokeWidth={2} />
            </button>
          </div>
        ))}
        {name === null ? (
          <button type="button" className="nbtab add" aria-label="New notebook" onClick={() => setName(`untitled-${nb.tabs.length + 1}`)}>
            <Plus size={14} strokeWidth={1.5} />
          </button>
        ) : (
          <input
            className="nbnew"
            autoFocus
            value={name}
            aria-label="New notebook name"
            onChange={(e) => setName(e.target.value)}
            onBlur={create}
            onKeyDown={(e) => {
              if (e.key === 'Enter') create();
              if (e.key === 'Escape') setName(null);
            }}
          />
        )}
      </div>

      <div className="pane-body nb" id="nb-body">
        {nb.cells.length === 0 ? (
          <div className="empty">
            <p>This notebook has no cells yet.</p>
            {KINDS.map((kind) => (
              <button key={kind} type="button" className="btn" onClick={() => act(api.addCell(kind))}>
                Add {KIND_LABEL[kind]}
              </button>
            ))}
          </div>
        ) : (
          <>
            {nb.cells.map((cell, i) => (
              <Fragment key={cell.id}>
                <CellView cell={cell} index={i} />
                <AddBetween after={cell.id} />
              </Fragment>
            ))}
            <AddBetween />
          </>
        )}
      </div>
    </div>
  );
}

/** The "+" line between cells. It only shows while the pointer is near it. */
function AddBetween({ after }: { after?: string }) {
  const act = useApp((s) => s.act);
  const apply = useApp((s) => s.apply);
  const editChart = useApp((s) => s.editChart);

  const add = (kind: CellKind) => {
    if (kind !== 'chart') {
      void act(api.addCell(kind, after));
      return;
    }
    // A new chart cell opens straight in the Explorer's builder.
    void act(
      api.addCell('chart', after).then((view) => {
        apply(view);
        const cell = view.cells.find((c) => c.kind === 'chart' && !c.chart?.source);
        if (cell) editChart(cell.id, emptyChart(useApp.getState().activePin ?? ''));
      }),
    );
  };

  return (
    <div className="between">
      {KINDS.map((kind) => (
        <button key={kind} type="button" onClick={() => add(kind)}>
          {KIND_LABEL[kind]}
        </button>
      ))}
    </div>
  );
}
