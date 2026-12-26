import { Fragment, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';

import * as actions from '../lib/actions';
import { ask, cellsAttachment, notebookAttachment } from '../lib/ask';
import { api } from '../lib/ipc';
import { KIND_LABEL, type CellKind } from '../lib/types';
import { useCellDrag } from '../lib/useCellDrag';
import { useApp } from '../store/app';
import { CellView } from './CellView';
import { FindBar } from './FindBar';
import { Menu } from './Menu';

const KINDS: CellKind[] = ['sql', 'python', 'markdown', 'chart'];

export function NotebookPane() {
  const nb = useApp((s) => s.nb);
  const act = useApp((s) => s.act);
  const [name, setName] = useState<string | null>(null);
  const { dragging, drop, start } = useCellDrag();
  const selected = useApp((s) => s.selected);
  const setSelected = useApp((s) => s.setSelected);

  if (!nb) return null;

  // What the bulk bar acts on, in notebook order.
  const picked = nb.cells.filter((c) => selected.includes(c.id));
  const pickedIds = picked.map((c) => c.id);
  const canUp = nb.cells.findIndex((c) => c.id === picked[0]?.id) > 0;
  const canDown = picked.length > 0 && nb.cells.findIndex((c) => c.id === picked[picked.length - 1].id) < nb.cells.length - 1;

  const create = () => {
    const trimmed = (name ?? '').trim();
    setName(null);
    if (trimmed) void act(api.createNotebook(trimmed));
  };

  const activate = (index: number) => {
    void act(api.activateNotebook(index));
    document.getElementById(`nbtab-${index}`)?.focus();
  };

  return (
    <div className="pane">
      <div className="nbtabs" role="tablist" aria-label="Open notebooks">
        {nb.tabs.map((tab, i) => (
          <div
            key={tab.path ?? tab.name}
            id={`nbtab-${i}`}
            role="tab"
            tabIndex={i === nb.active ? 0 : -1}
            aria-selected={i === nb.active}
            aria-controls="nb-body"
            className={`nbtab ${i === nb.active ? 'on' : ''}`}
            onClick={() => void act(api.activateNotebook(i))}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              void actions.closeTab(i);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void act(api.activateNotebook(i));
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                activate((i + (e.key === 'ArrowRight' ? 1 : -1) + nb.tabs.length) % nb.tabs.length);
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
                void actions.closeTab(i);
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
      <FindBar />

      <div className="pane-body nb" id="nb-body" role="tabpanel" aria-labelledby={`nbtab-${nb.active}`}>
        {nb.cells.length === 0 ? (
          <div className="empty">
            <p>This notebook has no cells yet.</p>
            {KINDS.map((kind) => (
              <button key={kind} type="button" className="btn" onClick={() => void actions.addCell(kind)}>
                Add {KIND_LABEL[kind]}
              </button>
            ))}
            <button type="button" className="link" onClick={() => ask(notebookAttachment(), 'What can I do with this data?')}>
              Or ask about this project
            </button>
          </div>
        ) : (
          <>
            <AddBetween before={nb.cells[0].id} />
            {nb.cells.map((cell, i) => (
              <Fragment key={cell.id}>
                <CellView cell={cell} index={i} dragging={dragging === cell.id} onDragStart={start} />
                <AddBetween after={cell.id} last={i === nb.cells.length - 1} />
              </Fragment>
            ))}
          </>
        )}
        {drop && <div className="dropline" style={{ top: drop.top }} />}
      </div>

      {picked.length > 1 && (
        <div className="bulkbar" role="toolbar" aria-label={`${picked.length} cells selected`}>
          <span className="num">{picked.length} cells</span>
          <button className="btn" type="button" onClick={() => ask(cellsAttachment(pickedIds), 'What do these cells do together?')}>
            Ask about these
          </button>
          <span className="sep" />
          <button className="btn" type="button" onClick={() => void actions.runCells(pickedIds)}>
            Run
          </button>
          <button className="btn icon" type="button" aria-label="Move up" title="Move up" disabled={!canUp} onClick={() => void actions.moveCells(pickedIds, false)}>
            <ArrowUp size={14} strokeWidth={1.5} />
          </button>
          <button className="btn icon" type="button" aria-label="Move down" title="Move down" disabled={!canDown} onClick={() => void actions.moveCells(pickedIds, true)}>
            <ArrowDown size={14} strokeWidth={1.5} />
          </button>
          <button className="btn" type="button" onClick={() => void actions.duplicateCells(pickedIds)}>
            Duplicate
          </button>
          <button className="btn danger" type="button" onClick={() => void actions.deleteCells(pickedIds)}>
            Delete
          </button>
          <button className="iconbtn" type="button" aria-label="Clear selection" title="Clear selection" onClick={() => setSelected([])}>
            <X size={14} strokeWidth={1.5} />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The "+" line between cells: one button, which opens the list of kinds. It shows
 * while the pointer is near it; the last one is always faintly there.
 */
function AddBetween({ after, before, last }: { after?: string; before?: string; last?: boolean }) {
  const items = KINDS.map((kind) => ({ label: `Add ${KIND_LABEL[kind]} cell`, onSelect: () => void actions.addCell(kind, { after, before }) }));
  return (
    <div className={`between ${last ? 'last' : ''}`}>
      <Menu label="Add cell" triggerClassName="add" align="left" trigger={<Plus size={11} strokeWidth={2} />} items={items} />
    </div>
  );
}
