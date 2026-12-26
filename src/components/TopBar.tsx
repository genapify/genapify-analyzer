import { FolderOpen, Redo2, Save, Search, Square, Undo2 } from 'lucide-react';

import * as actions from '../lib/actions';
import { useApp } from '../store/app';
import { AccountMenu } from './AccountMenu';
import { ThemeButton } from './ui';

export function TopBar() {
  const nb = useApp((s) => s.nb);
  const project = useApp((s) => s.project);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);

  const undo = nb?.undo;
  const redo = nb?.redo;

  return (
    <header className="topbar" data-tauri-drag-region="deep">
      <div className="brand">
        <span className="mark" />
        Analyzer
      </div>
      <div className="crumb">
        <b>{project?.name ?? 'No project'}</b>
        {nb && (
          <span className="mono">
            {' '}
            / {nb.name}
            {nb.dirty ? ' •' : ''}
          </span>
        )}
      </div>
      <div className="actions">
        <button className="btn" type="button" onClick={() => void actions.openFolder()}>
          <FolderOpen size={14} strokeWidth={1.5} />
          Open folder
        </button>
        <button className="btn" type="button" onClick={() => void actions.save()} disabled={!nb?.dirty} title="Save (Cmd+S)">
          <Save size={14} strokeWidth={1.5} />
          Save
        </button>
        <button className="btn icon" type="button" onClick={() => void actions.undo()} disabled={!undo} aria-label={undo ? `Undo ${undo.label}` : 'Undo'} title={undo ? `Undo ${undo.label} (Cmd+Z)` : 'Nothing to undo'}>
          <Undo2 size={14} strokeWidth={1.5} />
        </button>
        <button className="btn icon" type="button" onClick={() => void actions.redo()} disabled={!redo} aria-label={redo ? `Redo ${redo.label}` : 'Redo'} title={redo ? `Redo ${redo.label} (Cmd+Shift+Z)` : 'Nothing to redo'}>
          <Redo2 size={14} strokeWidth={1.5} />
        </button>
        <span className="rule" />
        {nb?.running ? (
          <button className="btn" type="button" onClick={() => void actions.stop()}>
            <Square size={12} strokeWidth={2} />
            Stop
          </button>
        ) : (
          <>
            <button className="btn" type="button" onClick={() => void actions.runAll()}>
              Run all
            </button>
            <button className="btn primary" type="button" onClick={() => void actions.runStale()} disabled={!nb?.stale} title="Run stale cells (Cmd+Shift+Enter)">
              Run stale ({nb?.stale ?? 0})
            </button>
          </>
        )}
        <span className="rule" />
        <button className="btn icon" type="button" onClick={() => setPaletteOpen(true)} aria-label="Commands" title="Commands (Cmd+K)">
          <Search size={14} strokeWidth={1.5} />
        </button>
        <ThemeButton />
        <span className="rule" />
        <AccountMenu />
      </div>
    </header>
  );
}
