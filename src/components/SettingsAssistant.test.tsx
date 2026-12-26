// The assistant's settings, as the page holds them.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { mount } from '../test/page';
import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { SettingsAssistant } from './SettingsAssistant';

vi.mock('../lib/ipc', () => ({ api: { agentKeyHas: vi.fn(), agentKeySet: vi.fn(), agentKeyDelete: vi.fn() } }));

beforeEach(() => {
  vi.mocked(api.agentKeyHas).mockResolvedValue(true);
  useApp.setState({ toasts: [] });
  useAgent.setState({
    status: { state: 'online', error: null, node: 'v22', models: [{ id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', context_window: 200_000, max_tokens: 64_000 }], busy: false },
    settings: { provider: 'anthropic', model: 'claude-sonnet-5-6', thinking_level: 'medium', permission: 'ask-all' },
  });
});

describe('the assistant section', () => {
  it('holds the model, the thinking level, the permission and the key', async () => {
    const page = mount();
    await page.draw(<SettingsAssistant />);
    expect(page.find('h1').textContent).toBe('Assistant');
    expect(page.texts('.srow-label > span, .srow-label > label')).toEqual(['Model', 'Thinking', 'Permission', 'API key']);
    expect(page.texts('#agent-model option')).toEqual(['Claude Sonnet 5.6']);
    expect(page.texts('.seg button')).toEqual(['Off', 'Low', 'Medium', 'High']);
    expect(page.texts('.choice b')).toEqual(['Ask for every operation', 'Ask before changes only', 'Allow everything']);
    expect(page.find<HTMLInputElement>('#agent-key').placeholder).toBe('Saved in the keychain');
  });
});
