import { useApp } from '../store/app';

export function StatusBar() {
  const python = useApp((s) => s.python);
  const project = useApp((s) => s.project);
  const notice = useApp((s) => s.notice);
  const running = useApp((s) => s.nb?.running);

  return (
    <footer className="status">
      <span title={python?.error ?? undefined}>
        <i className={python?.available ? '' : 'off'} />
        {python?.available ? `Python ${python.version ?? ''}`.trim() : `Python not available${python?.error ? `: ${python.error}` : ''}`}
      </span>
      <span>
        <i />
        DuckDB ready
      </span>
      {running && <span>Running…</span>}
      <span className="mono path">{project?.path}</span>
      <span className="sp" />
      {notice && <span className="notice">{notice}</span>}
    </footer>
  );
}
