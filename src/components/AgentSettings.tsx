// The assistant's settings: which model it talks to, the key it uses, how much
// it has to ask, and which tools it may use in the project that is open.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { agentApi } from '../lib/agent-ipc';
import type { AgentToolInfo } from '../lib/types';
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

/**
 * The settings themselves, without a dialog around them. Draw this wherever the
 * assistant's settings belong: in the Assistant pane's dialog, and in the app's
 * Settings page. It reads and writes the assistant's own store, so it takes no
 * state of its own; `onDone` is called after Save, when there is somewhere to go.
 */
export function AssistantSettings({ onDone }: { onDone?: () => void }) {
  const status = useAgent((s) => s.status);
  const settings = useAgent((s) => s.settings);
  const policy = useAgent((s) => s.policy);
  const save = useAgent((s) => s.saveSettings);
  const savePolicy = useAgent((s) => s.savePolicy);
  const setKey = useAgent((s) => s.setKey);
  const hasKey = useAgent((s) => s.hasKey);

  const [model, setModel] = useState(settings?.model ?? '');
  const [thinking, setThinking] = useState(settings?.thinking_level ?? 'medium');
  const [permission, setPermission] = useState(settings?.permission ?? 'ask-all');
  const [key, setKeyValue] = useState('');
  const [keyState, setKeyState] = useState<'unknown' | 'saved' | 'missing'>('unknown');
  const [tools, setTools] = useState<AgentToolInfo[]>([]);

  // The settings may still be loading when this is first drawn.
  useEffect(() => {
    if (!settings) return;
    setModel(settings.model);
    setThinking(settings.thinking_level);
    setPermission(settings.permission);
  }, [settings]);

  useEffect(() => {
    void hasKey().then((present) => setKeyState(present ? 'saved' : 'missing'));
  }, [hasKey]);

  useEffect(() => {
    void agentApi
      .tools()
      .then(setTools)
      .catch(() => undefined);
  }, []);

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
    onDone?.();
  };

  const toggleTool = (name: string, allowed: boolean) => {
    const disabled = policy.disabled.filter((turnedOff) => turnedOff !== name);
    if (!allowed) disabled.push(name);
    void savePolicy({ disabled });
  };

  return (
    <>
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

      {tools.length > 0 && (
        <div className="field">
          <label>Tools in this project</label>
          <div className="toollist">
            {tools.map((tool) => (
              <label key={tool.name} className="toolrow">
                <input
                  type="checkbox"
                  checked={!policy.disabled.includes(tool.name)}
                  onChange={(e) => toggleTool(tool.name, e.target.checked)}
                />
                <span className="toolname">{tool.label}</span>
                {tool.writes && <span className="tag">changes</span>}
                <span className="tooldesc">{tool.description}</span>
              </label>
            ))}
          </div>
          <small>A tool that is turned off is not offered to the assistant in this project.</small>
        </div>
      )}

      <div className="dialog-actions">
        {onDone && (
          <button className="btn" type="button" onClick={onDone}>
            Cancel
          </button>
        )}
        <button className="btn primary" type="button" onClick={() => void saveSettings()}>
          Save
        </button>
      </div>
    </>
  );
}

/** The assistant's settings in a dialog of their own. */
export function AgentSettingsDialog({ onClose }: { onClose: () => void }) {
  return createPortal(
    <div className="backdrop" onClick={onClose}>
      <div className="dialog sheet" role="dialog" aria-label="Assistant settings" onClick={(e) => e.stopPropagation()}>
        <h2>Assistant</h2>
        <p className="hint">The assistant runs in its own process. If it stops, the notebook keeps working.</p>
        <AssistantSettings onDone={onClose} />
      </div>
    </div>,
    document.body,
  );
}
