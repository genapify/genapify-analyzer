// The kernel that runs Python cells.

import { useApp } from '../store/app';
import { Group, Row } from './forms';

export function SettingsPython() {
  const python = useApp((s) => s.python);
  const setup = useApp((s) => s.setup);
  const running = useApp((s) => s.nb?.running);
  const restartKernel = useApp((s) => s.restartKernel);
  const setupPython = useApp((s) => s.setupPython);

  const available = !!python?.available;
  const status = available ? `Python ${python.version ?? ''}`.trim() : setup?.running ? 'Setting up Python' : 'Python is not available';

  return (
    <Group title="Python" hint="The kernel that runs Python cells. SQL cells do not need it." heading="h1">
      <Row label="Status" hint={available ? 'The kernel is running.' : 'SQL cells still work without it.'}>
        <span className="srow-value">
          <i className={`dot ${available ? 'ok' : 'off'}`} aria-hidden="true" />
          {status}
        </span>
      </Row>
      {python?.path && (
        <Row label="Interpreter" hint="The Python the kernel runs.">
          <span className="srow-value mono path" title={python.path}>
            {python.path}
          </span>
        </Row>
      )}
      {python?.error && !setup && (
        <Row label="Problem">
          <span className="srow-value error-text">{python.error}</span>
        </Row>
      )}
      {setup?.running && (
        <Row label="Setting up" hint="This takes a few minutes.">
          <span className="srow-value mono path">{setup.line}</span>
        </Row>
      )}
      {setup && !setup.running && (
        <Row label="Setup failed">
          <span className="srow-value error-text">{setup.error}</span>
        </Row>
      )}
      {available ? (
        <Row label="Restart the kernel" hint="Clears everything Python has in memory. Cells that ran are marked stale.">
          <button className="btn" type="button" disabled={running} onClick={() => void restartKernel()}>
            Restart kernel
          </button>
        </Row>
      ) : (
        <Row
          label="Set up Python"
          hint="Creates sidecar/.venv and installs the packages in sidecar/requirements.txt. To use another interpreter, set ANALYZER_PYTHON."
          wide
        >
          <button className="btn primary" type="button" disabled={setup?.running} onClick={() => void setupPython()}>
            Set up Python
          </button>
        </Row>
      )}
    </Group>
  );
}
