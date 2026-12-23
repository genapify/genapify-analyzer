import { open } from '@tauri-apps/plugin-dialog';
import { FolderOpen, Moon, Save, Square, Sun } from 'lucide-react';

import { api } from '../lib/ipc';
import { isDark } from '../lib/theme';
import { useApp } from '../store/app';

export function TopBar() {
  const nb = useApp((s) => s.nb);
  const project = useApp((s) => s.project);
  const prefs = useApp((s) => s.prefs);
  const act = useApp((s) => s.act);
  const flash = useApp((s) => s.flash);
  const setProject = useApp((s) => s.setProject);
  const setTheme = useApp((s) => s.setTheme);
  const setDensity = useApp((s) => s.setDensity);

  const openFolder = async () => {
    try {
      const dir = await open({ directory: true, title: 'Open project folder' });
      if (typeof dir === 'string') setProject(await api.openProject(dir));
    } catch (err) {
      flash(String(err));
    }
  };

  const dark = isDark(prefs.theme);

  return (
    <header className="topbar">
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
        <button className="btn" type="button" onClick={openFolder}>
          <FolderOpen size={14} strokeWidth={1.5} />
          Open folder
        </button>
        <button className="btn" type="button" onClick={() => act(api.saveNotebook())} disabled={!nb?.dirty}>
          <Save size={14} strokeWidth={1.5} />
          Save
        </button>
        {nb?.running ? (
          <button className="btn" type="button" onClick={() => act(api.stop())}>
            <Square size={12} strokeWidth={2} />
            Stop
          </button>
        ) : (
          <>
            <button className="btn" type="button" onClick={() => act(api.runAll())}>
              Run all
            </button>
            <button className="btn primary" type="button" onClick={() => act(api.runStale())} disabled={!nb?.stale}>
              Run stale ({nb?.stale ?? 0})
            </button>
          </>
        )}
        <div className="seg" role="group" aria-label="Density">
          {(['compact', 'comfortable'] as const).map((d) => (
            <button key={d} type="button" className={prefs.density === d ? 'on' : ''} aria-pressed={prefs.density === d} onClick={() => setDensity(d)}>
              {d === 'compact' ? 'Compact' : 'Comfortable'}
            </button>
          ))}
        </div>
        <button className="btn icon" type="button" onClick={() => setTheme(dark ? 'light' : 'dark')} aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}>
          {dark ? <Sun size={15} strokeWidth={1.5} /> : <Moon size={15} strokeWidth={1.5} />}
        </button>
      </div>
    </header>
  );
}
