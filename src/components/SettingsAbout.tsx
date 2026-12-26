// What this app is, and where its shortcuts are.

import { useDialog } from '../lib/dialog';
import { useApp } from '../store/app';
import { Group, Row } from './forms';

export function SettingsAbout() {
  const version = useApp((s) => s.version);
  const showShortcuts = useDialog((s) => s.showShortcuts);

  return (
    <Group title="About" hint="Analyzer, a notebook app for data analysis." heading="h1">
      <Row label="Version">
        <span className="srow-value num">{version || 'Unknown'}</span>
      </Row>
      <Row label="Keyboard shortcuts" hint="Every shortcut the app has.">
        <button className="btn" type="button" onClick={showShortcuts}>
          Show
        </button>
      </Row>
      <Row label="Your data" hint="Accounts and settings are kept on this Mac, and so are your notebooks and data files.">
        <span className="srow-value">On this Mac</span>
      </Row>
    </Group>
  );
}
