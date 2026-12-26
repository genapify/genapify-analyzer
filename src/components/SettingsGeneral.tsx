// How Analyzer looks and reads.

import { useState, type ReactNode } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';

import { errorText } from '../lib/errors';
import { api } from '../lib/ipc';
import { CODE_SIZES, type ThemePref } from '../lib/theme';
import { useApp } from '../store/app';
import { Group, Row, Segmented, Switch } from './forms';

const THEMES: [ThemePref, ReactNode][] = [
  ['system', (<><Monitor size={13} strokeWidth={1.5} />System</>)],
  ['light', (<><Sun size={13} strokeWidth={1.5} />Light</>)],
  ['dark', (<><Moon size={13} strokeWidth={1.5} />Dark</>)],
];

export function SettingsGeneral() {
  const prefs = useApp((s) => s.prefs);
  const setPrefs = useApp((s) => s.setPrefs);
  const recent = useApp((s) => s.recent);
  const setRecent = useApp((s) => s.setRecent);
  const toast = useApp((s) => s.toast);
  const [clearing, setClearing] = useState(false);

  const clearRecent = async () => {
    setClearing(true);
    try {
      setRecent(await api.clearRecent());
      toast('info', 'Recent projects cleared');
    } catch (err) {
      toast('error', errorText(err));
    }
    setClearing(false);
  };

  return (
    <Group title="General" hint="How Analyzer looks and reads." heading="h1">
      <Row label="Appearance" hint="Follow the system, or pick one.">
        <Segmented label="Appearance" value={prefs.theme} options={THEMES} onChange={(theme) => setPrefs({ theme })} />
      </Row>
      <Row label="Code size" hint="The size of code in cells, in pixels.">
        <Segmented label="Code size" value={prefs.codeSize} options={CODE_SIZES.map((size) => [size, size])} onChange={(codeSize) => setPrefs({ codeSize })} />
      </Row>
      <Row label="Line numbers" hint="Show line numbers in SQL and Python cells.">
        <Switch label="Line numbers" checked={prefs.lineNumbers} onChange={(lineNumbers) => setPrefs({ lineNumbers })} />
      </Row>
      <Row label="Recent projects" hint="The projects the command palette offers to reopen.">
        <span className="srow-value">{recent.length === 1 ? '1 remembered' : `${recent.length} remembered`}</span>
        <button className="btn" type="button" disabled={!recent.length || clearing} onClick={() => void clearRecent()}>
          Clear
        </button>
      </Row>
    </Group>
  );
}
