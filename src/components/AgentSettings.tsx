// The assistant's settings: which model it talks to, and the key it uses.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { useAgent } from '../store/agent';

const PERMISSIONS = [
  { id: 'ask-all', label: 'Ask for every operation', hint: 'Nothing happens until you say yes.' },
  { id: 'ask-writes', label: 'Ask before changes only', hint: 'Reading is free; changing anything needs you.' },
  { id: 'allow', label: 'Allow everything', hint: 'The assistant works on its own. You can still undo it.' },
];

const THINKING_LEVELS = [
  { id: 'off', label: 'Off' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

export function AgentSettingsDialog({ onClose }: { onClose: () => void }) {
  const status = useAgent((s) => s.status);
  const settings = useAgent((s) => s.settings);
  const save = useAgent((s) => s.saveSettings);
  const setKey = useAgent((s) => s.setKey);
  const hasKey = useAgent((s) => s.hasKey);

  const [model, setModel] = useState(settings?.model ?? '');
  const [thinking, setThinking] = useState(settings?.thinking_level ?? 'medium');
  const [permission, setPermission] = useState(settings?.permission ?? 'ask-all');
  const [key, setKeyValue] = useState('');
  const [keyState, setKeyState] = useState<'unknown' | 'saved' | 'missing'>('unknown');

  useEffect(() => {
    void hasKey().then((present) => setKeyState(present ? 'saved' : 'missing'));
  }, [hasKey]);

  const models = status?.models ?? [];
  const chosen = models.find((m) => m.id === model);

  const saveKey = async () => {
    if (!key.trim()) return;
    await setKey(settings?.provider ?? 'anthropic', key.trim());
    setKeyValue('');
    setKeyState('saved');
  };

  const saveSettings = async () => {
    await save({
      provider: settings?.provider ?? 'anthropic',
      model: model || models[0]?.id || '',
      thinking_level: thinking,
      permission,
    });
    onClose();
  };

  return createPortal(
    <div className="backdrop" onClick={onClose}>
      <div className="dialog sheet" role="dialog" aria-label="Assistant settings" onClick={(e) => e.stopPropagation()}>
        <h2>Assistant</h2>
        <p className="hint">The assistant runs in its own process. If it stops, the notebook keeps working.</p>

        <div className="field">
          <label htmlFor="agent-model">Model</label>
          <select id="agent-model" value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          {chosen && <small>{chosen.context_window.toLocaleString()} token context</small>}
        </div>

        <div className="field">
          <label htmlFor="agent-thinking">Thinking</label>
          <select id="agent-thinking" value={thinking} onChange={(e) => setThinking(e.target.value)}>
            {THINKING_LEVELS.map((level) => (
              <option key={level.id} value={level.id}>
                {level.label}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="agent-permission">Permission</label>
          <select id="agent-permission" value={permission} onChange={(e) => setPermission(e.target.value)}>
            {PERMISSIONS.map((mode) => (
              <option key={mode.id} value={mode.id}>
                {mode.label}
              </option>
            ))}
          </select>
          <small>{PERMISSIONS.find((mode) => mode.id === permission)?.hint}</small>
        </div>

        <div className="field">
          <label htmlFor="agent-key">API key</label>
          <input
            id="agent-key"
            type="password"
            autoComplete="off"
            placeholder={keyState === 'saved' ? 'Saved in the keychain' : 'sk-ant-…'}
            value={key}
            onChange={(e) => setKeyValue(e.target.value)}
          />
          <small>
            {keyState === 'saved'
              ? 'A key is stored in the system keychain. Type a new one to replace it.'
              : 'The key is kept in the system keychain. It never reaches the notebook, and it is never written to a project file.'}
          </small>
          {key.trim() && (
            <button className="btn" type="button" onClick={() => void saveKey()}>
              Save key
            </button>
          )}
        </div>

        <div className="dialog-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="button" onClick={() => void saveSettings()}>
            Save
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
