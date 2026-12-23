import * as actions from '../lib/actions';
import { useApp } from '../store/app';
import { Popover } from './Popover';

export function StatusBar() {
  const python = useApp((s) => s.python);
  const project = useApp((s) => s.project);
  const nb = useApp((s) => s.nb);
  const setup = useApp((s) => s.setup);
  const setupPython = useApp((s) => s.setupPython);
  const restartKernel = useApp((s) => s.restartKernel);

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
            {python?.available ? `Python ${python.version ?? ''}`.trim() : setup?.running ? 'Setting up Python…' : 'Python not available'}
          </>
        }
      >
        {(close) => (
          <div className="python-pop">
            <p className="python-title">{python?.available ? `Python ${python.version ?? ''}`.trim() : 'Python is not available'}</p>
            {python?.path && <p className="hint mono">{python.path}</p>}
            {python?.error && !setup && <p className="python-error">{python.error}</p>}
            {setup?.running && <p className="hint mono python-line">{setup.line}</p>}
            {setup && !setup.running && <p className="python-error">{setup.error}</p>}
            {!python?.available && !setup && (
              <>
                <button className="btn primary" type="button" onClick={() => void setupPython()}>
                  Set up Python
                </button>
                <p className="hint">
                  It creates <code>sidecar/.venv</code> and installs the packages in <code>sidecar/requirements.txt</code>. To do it by hand, follow the README, or set{' '}
                  <code>ANALYZER_PYTHON</code> to an interpreter that already has them.
                </p>
              </>
            )}
            {python?.available && (
              <button
                className="btn"
                type="button"
                disabled={nb?.running}
                onClick={() => {
                  close();
                  void restartKernel();
                }}
              >
                Restart kernel
              </button>
            )}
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
