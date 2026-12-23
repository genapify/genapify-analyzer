import * as actions from '../lib/actions';
import { useApp } from '../store/app';
import { Popover } from './Popover';

export function StatusBar() {
  const python = useApp((s) => s.python);
  const project = useApp((s) => s.project);
  const nb = useApp((s) => s.nb);

  const runnable = nb?.cells.filter((c) => c.kind !== 'markdown') ?? [];
  const settled = runnable.filter((c) => c.state === 'ok' || c.state === 'error' || c.state === 'blocked').length;

  return (
    <footer className="status">
      <Popover
        label="Python status"
        triggerClassName="status-item"
        align="left"
        trigger={
          <>
            <i className={python?.available ? '' : 'off'} />
            {python?.available ? `Python ${python.version ?? ''}`.trim() : 'Python not available'}
          </>
        }
      >
        {(close) => (
          <div className="python-pop">
            <p className="python-title">{python?.available ? `Python ${python.version ?? ''}`.trim() : 'Python is not available'}</p>
            {python?.path && <p className="hint mono">{python.path}</p>}
            {python?.error && <p className="python-error">{python.error}</p>}
            {!python?.available && (
              <p className="hint">
                Create <code>sidecar/.venv</code> as the README says, or set <code>ANALYZER_PYTHON</code> to an interpreter that has the packages in{' '}
                <code>sidecar/requirements.txt</code>.
              </p>
            )}
            <button
              className="btn"
              type="button"
              disabled={!python?.available || nb?.running}
              onClick={() => {
                close();
                void actions.restartKernel();
              }}
            >
              Restart kernel
            </button>
          </div>
        )}
      </Popover>
      <span>
        <i />
        DuckDB ready
      </span>
      {nb?.running && (
        <span>
          Running {settled} of {runnable.length}
        </span>
      )}
      {project && (
        <button className="status-item path mono" type="button" title="Copy the project path" onClick={() => void actions.copy(project.path, 'Project path')}>
          {project.path}
        </button>
      )}
    </footer>
  );
}
