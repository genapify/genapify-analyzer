// The assistant: which model it talks to, what it may do, and the key it uses.

import { useEffect, useState } from 'react';

import { errorText } from '../lib/errors';
import { api } from '../lib/ipc';
import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { Group, Row, Segmented } from './forms';
import { Loading } from './ui';

const PERMISSIONS = [
  { id: 'ask-all', label: 'Ask for every operation', hint: 'Nothing happens until you say yes.' },
  { id: 'ask-writes', label: 'Ask before changes only', hint: 'Reading is free; changing anything needs you.' },
  { id: 'allow', label: 'Allow everything', hint: 'The assistant works on its own. You can still undo it.' },
];

const THINKING: [string, string][] = [
  ['off', 'Off'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
];

export function SettingsAssistant() {
  const status = useAgent((s) => s.status);
  const settings = useAgent((s) => s.settings);
  const save = useAgent((s) => s.saveSettings);
  const setKey = useAgent((s) => s.setKey);
  const hasKey = useAgent((s) => s.hasKey);
  const toast = useApp((s) => s.toast);

  const [key, setKeyValue] = useState('');
  const [keyState, setKeyState] = useState<'unknown' | 'saved' | 'missing'>('unknown');
  const [keyBusy, setKeyBusy] = useState(false);

  useEffect(() => {
    void hasKey()
      .then((present) => setKeyState(present ? 'saved' : 'missing'))
      .catch(() => setKeyState('missing'));
  }, [hasKey]);

  if (!settings) return <Loading label="Loading the assistant's settings" />;

  const provider = settings.provider || 'anthropic';
  const models = status?.models ?? [];
  const chosen = models.find((model) => model.id === settings.model);

  /** Saves one setting at once, as it is changed. */
  const update = (patch: Partial<typeof settings>) => {
    void save({ ...settings, ...patch }).catch((err) => toast('error', errorText(err)));
  };

  const saveKey = async () => {
    if (!key.trim() || keyBusy) return;
    setKeyBusy(true);
    try {
      await setKey(provider, key.trim());
      setKeyValue('');
      setKeyState('saved');
      toast('info', 'API key saved to the keychain');
    } catch (err) {
      toast('error', errorText(err));
    }
    setKeyBusy(false);
  };

  const removeKey = async () => {
    if (keyBusy) return;
    setKeyBusy(true);
    try {
      await api.deleteAgentKey(provider);
      setKeyState('missing');
      toast('info', 'API key removed');
    } catch (err) {
      toast('error', errorText(err));
    }
    setKeyBusy(false);
  };

  return (
    <Group title="Assistant" hint="The model it talks to, and what it may do." heading="h1">
      <Row label="Model" hint={chosen ? `${chosen.context_window.toLocaleString()} token context. Applies from your next message.` : 'Applies from your next message.'} htmlFor="agent-model">
        {models.length ? (
          <select id="agent-model" className="input" value={settings.model} onChange={(e) => update({ model: e.target.value })}>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="srow-value mono" title="The assistant starts with your first message, and the models appear once it runs.">
            {settings.model || 'Not chosen yet'}
          </span>
        )}
      </Row>
      <Row label="Thinking" hint="How long it reasons before it answers.">
        <Segmented label="Thinking" value={settings.thinking_level} options={THINKING} onChange={(thinking_level) => update({ thinking_level })} />
      </Row>
      <Row label="Permission" hint="What it may do without asking you first." wide>
        <div className="choices" role="group" aria-label="Permission">
          {PERMISSIONS.map((mode) => (
            <button key={mode.id} type="button" className="choice" aria-pressed={settings.permission === mode.id} onClick={() => update({ permission: mode.id })}>
              <i aria-hidden="true" />
              <span>
                <b>{mode.label}</b>
                <small>{mode.hint}</small>
              </span>
            </button>
          ))}
        </div>
      </Row>
      <Row
        label="API key"
        hint={
          keyState === 'saved'
            ? 'A key is stored in the system keychain. Type a new one to replace it.'
            : 'The key is kept in the system keychain. It never reaches the notebook, and it is never written to a project file.'
        }
        wide
      >
        <div className="btnrow">
          <input
            id="agent-key"
            className="input"
            type="password"
            autoComplete="off"
            placeholder={keyState === 'saved' ? 'Saved in the keychain' : 'sk-ant-…'}
            value={key}
            onChange={(e) => setKeyValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void saveKey();
              }
            }}
          />
          <button className="btn" type="button" disabled={!key.trim() || keyBusy} onClick={() => void saveKey()}>
            Save key
          </button>
          {keyState === 'saved' && (
            <button className="btn" type="button" disabled={keyBusy} onClick={() => void removeKey()}>
              Remove key
            </button>
          )}
        </div>
      </Row>
    </Group>
  );
}
