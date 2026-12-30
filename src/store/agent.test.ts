// The assistant's conversation logic, without the app around it.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { agentApi } from '../lib/agent-ipc';
import { emit, resetListeners } from '../test/agent-mock';
import type { AgentApproval, AgentQuestion, AgentStatus } from '../lib/types';
import { useAgent } from './agent';

vi.mock('../lib/agent-ipc', async () => ({ agentApi: (await import('../test/agent-mock')).makeAgentApi() }));

const state = () => useAgent.getState();

beforeEach(async () => {
  resetListeners();
  useAgent.setState({
    status: null,
    settings: null,
    policy: { disabled: [] },
    sessions: [],
    sessionId: null,
    messages: [],
    tools: [],
    approvals: [],
    questions: [],
    draft: '',
    attached: [],
    busy: false,
  });
  await state().listen();
});

describe('a turn', () => {
  it('shows what the user sent and starts working', async () => {
    await state().send('What is in the table?');
    expect(state().messages).toEqual([expect.objectContaining({ role: 'user', text: 'What is in the table?' })]);
    expect(state().busy).toBe(true);
    expect(agentApi.prompt).toHaveBeenCalledWith('What is in the table?', []);
  });

  it('does not send an empty message', async () => {
    await state().send('   ');
    expect(state().messages).toHaveLength(0);
    expect(agentApi.prompt).not.toHaveBeenCalled();
  });

  it('sends what the user pointed at, and clears it', async () => {
    state().attach({ id: 'c1', kind: 'cell', label: 'Cell 1' });
    await state().send('Explain this');
    expect(agentApi.prompt).toHaveBeenCalledWith('Explain this', [{ id: 'c1', kind: 'cell', label: 'Cell 1' }]);
    expect(state().attached).toEqual([]);
  });

  it('joins the pieces of an answer into one message', () => {
    emit('delta', { requestId: 'r1', text: 'The table ' });
    emit('delta', { requestId: 'r1', text: 'has 48 rows.' });
    expect(state().messages).toEqual([expect.objectContaining({ role: 'assistant', text: 'The table has 48 rows.', streaming: true })]);
    emit('done', { requestId: 'r1' });
    expect(state().messages[0].streaming).toBe(false);
    expect(state().busy).toBe(false);
  });

  it('starts a new message when the assistant speaks again after a tool', () => {
    emit('delta', { requestId: 'r1', text: 'Looking.' });
    emit('done', { requestId: 'r1' });
    emit('delta', { requestId: 'r1', text: 'Found it.' });
    expect(state().messages.map((m) => m.text)).toEqual(['Looking.', 'Found it.']);
  });

  it('reports a failure and stops working', () => {
    state().send('hello');
    emit('error', { requestId: 'r1', message: 'The provider is limiting requests.', kind: 'rate_limit' });
    expect(state().messages.at(-1)).toEqual(expect.objectContaining({ role: 'error', kind: 'rate_limit' }));
    expect(state().busy).toBe(false);
  });

  it('shows a tool while it runs, and takes it away when it is done', () => {
    emit('tool', { requestId: 'r1', callId: 'c', name: 'query', status: 'running' });
    expect(state().tools).toEqual([{ callId: 'c', name: 'query', status: 'running' }]);
    emit('tool', { requestId: 'r1', callId: 'c', name: 'query', status: 'done' });
    expect(state().tools).toEqual([]);
  });
});

describe('steering', () => {
  it('is shown as the user speaking while the assistant works', async () => {
    await state().send('Count the rows');
    await state().steer('Actually group by region');
    expect(state().messages.at(-1)).toEqual(
      expect.objectContaining({ role: 'user', text: 'Actually group by region', steered: true }),
    );
    expect(agentApi.steer).toHaveBeenCalledWith('Actually group by region');
    // The answer to the correction is a message of its own.
    emit('delta', { requestId: 'r1', text: 'By region:' });
    expect(state().messages.at(-1)).toEqual(expect.objectContaining({ role: 'assistant', text: 'By region:' }));
  });

  it('is not sent when nothing is happening', async () => {
    await state().steer('no one is listening');
    expect(agentApi.steer).not.toHaveBeenCalled();
  });
});

describe('what the assistant waits for', () => {
  it('lets the user permit an operation once', async () => {
    const approval: AgentApproval = { callId: 'k1', name: 'add_cell', arguments: { kind: 'sql' }, preview: 'Add a sql cell' };
    emit('approval', approval);
    expect(state().approvals).toEqual([approval]);
    await state().approve(true);
    expect(agentApi.approve).toHaveBeenCalledWith('k1', true);
    expect(state().approvals).toEqual([]);
  });

  it('keeps a second request behind the first, and takes them in order', async () => {
    const first: AgentApproval = { callId: 'k1', name: 'add_cell', arguments: {}, preview: 'Add one' };
    const second: AgentApproval = { callId: 'k2', name: 'add_cell', arguments: {}, preview: 'Add another' };
    emit('approval', first);
    emit('approval', second);
    expect(state().approvals).toEqual([first, second]);
    await state().approve(true);
    expect(agentApi.approve).toHaveBeenCalledWith('k1', true);
    expect(state().approvals).toEqual([second]);
    await state().approve(false);
    expect(agentApi.approve).toHaveBeenCalledWith('k2', false);
    expect(state().approvals).toEqual([]);
  });

  it('does nothing when nothing is waiting', async () => {
    await state().approve(true);
    expect(agentApi.approve).not.toHaveBeenCalled();
  });

  it('takes the answer to a question, and shows it', async () => {
    const question: AgentQuestion = { callId: 'q1', question: 'Which region?', options: ['North', 'West'] };
    emit('question', question);
    await state().answer('North');
    expect(agentApi.answer).toHaveBeenCalledWith('q1', 'North');
    expect(state().questions).toEqual([]);
    expect(state().messages.at(-1)).toEqual(expect.objectContaining({ role: 'user', text: 'North', steered: true }));
  });

  it('takes no answer for an answer', async () => {
    emit('question', { callId: 'q1', question: 'Which region?', options: [] });
    await state().answer('');
    expect(agentApi.answer).toHaveBeenCalledWith('q1', '');
    expect(state().messages).toHaveLength(0);
  });
});

describe('conversations', () => {
  it('shows what was said when one is opened', () => {
    emit('session', {
      id: 's1',
      messages: [
        { role: 'user', text: 'one' },
        { role: 'assistant', text: 'first' },
      ],
    });
    expect(state().sessionId).toBe('s1');
    expect(state().messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'one'],
      ['assistant', 'first'],
    ]);
  });

  it('starts empty when a new one begins', async () => {
    emit('session', { id: 's1', messages: [{ role: 'user', text: 'one' }] });
    await state().newSession();
    expect(state().messages).toEqual([]);
    expect(state().sessionId).toBeNull();
    expect(agentApi.newSession).toHaveBeenCalled();
  });

  it('picks up the most recent one when the app starts', async () => {
    vi.mocked(agentApi.sessions).mockResolvedValueOnce([
      { id: 'new', title: 'today', updated: 2, messages: 2 },
      { id: 'old', title: 'yesterday', updated: 1, messages: 2 },
    ]);
    await state().init();
    expect(agentApi.openSession).toHaveBeenCalledWith('new');
  });

  it('does not open anything when there is nothing to open', async () => {
    vi.mocked(agentApi.sessions).mockResolvedValueOnce([]);
    await state().init();
    expect(agentApi.openSession).not.toHaveBeenCalled();
  });
});

describe('a conversation that has only just been created', () => {
  it('keeps the message that is on its way', async () => {
    await state().send('What is in the table?');
    // The backend drops the conversation for the project, then the sidecar creates one.
    emit('session', { id: '', messages: [] });
    emit('session', { id: 's1', messages: [] });
    expect(state().sessionId).toBe('s1');
    expect(state().messages.map((m) => [m.role, m.text])).toEqual([['user', 'What is in the table?']]);
  });

  it('shows nothing when nothing was sent', () => {
    emit('session', { id: '', messages: [] });
    expect(state().messages).toEqual([]);
  });

  it('keeps the message when the conversation is opened again under it', async () => {
    emit('session', {
      id: 's1',
      messages: [
        { role: 'user', text: 'one' },
        { role: 'assistant', text: 'first' },
      ],
    });
    await state().send('two');
    // The assistant was restarted: it says what the conversation holds, which is all but the message on its way.
    emit('session', {
      id: 's1',
      messages: [
        { role: 'user', text: 'one' },
        { role: 'assistant', text: 'first' },
      ],
    });
    expect(state().messages.map((m) => m.text)).toEqual(['one', 'first', 'two']);
  });

  it('shows another conversation for what it is', async () => {
    await state().send('What is in the table?');
    emit('session', { id: 's2', messages: [{ role: 'user', text: 'something else' }] });
    expect(state().sessionId).toBe('s2');
    expect(state().messages.map((m) => m.text)).toEqual(['something else']);
  });
});

describe('a turn that is stopped', () => {
  it('drops what it was waiting for', async () => {
    await state().send('add a cell');
    emit('approval', { callId: 'k1', name: 'add_cell', arguments: {}, preview: '' });
    emit('question', { callId: 'q1', question: 'Which region?', options: [] });
    emit('tool', { requestId: 'r1', callId: 'c', name: 'query', status: 'running' });
    emit('delta', { requestId: 'r1', text: 'Looking' });

    emit('aborted', { requestId: 'r1' });

    expect(state().busy).toBe(false);
    expect(state().approvals).toEqual([]);
    expect(state().questions).toEqual([]);
    expect(state().tools).toEqual([]);
    expect(state().messages.at(-1)).toEqual(expect.objectContaining({ role: 'assistant', text: 'Looking', streaming: false }));
    // The message the user sent is still there.
    expect(state().messages[0].text).toBe('add a cell');
  });

  it('is stopped before another conversation is started', async () => {
    await state().send('count the rows');
    await state().newSession();
    expect(agentApi.abort).toHaveBeenCalled();
    expect(state().messages).toEqual([]);
    expect(state().sessionId).toBeNull();

    vi.mocked(agentApi.abort).mockClear();
    await state().openSession('s1');
    expect(agentApi.abort).toHaveBeenCalled();
    expect(agentApi.openSession).toHaveBeenCalledWith('s1');
  });
});

describe('another account, or another project', () => {
  it('starts with nothing of the one before', async () => {
    useAgent.setState({
      messages: [{ id: 'm1', role: 'user', text: 'A asked this' }],
      sessionId: 'a1',
      draft: 'half typed',
      attached: [{ id: 'c1', kind: 'cell', label: 'Cell 1' }],
      policy: { disabled: ['write_file'] },
      sessions: [{ id: 'a1', title: 'A', updated: 1, messages: 1 }],
      approvals: [{ callId: 'k1', name: 'add_cell', arguments: {}, preview: '' }],
    });
    vi.mocked(agentApi.sessions).mockResolvedValueOnce([]);

    await state().init();

    expect(state().messages).toEqual([]);
    expect(state().sessionId).toBeNull();
    expect(state().draft).toBe('');
    expect(state().attached).toEqual([]);
    expect(state().sessions).toEqual([]);
    expect(state().approvals).toEqual([]);
    // The tool switches are the ones of the project that is open now, not the one before.
    expect(state().policy).toEqual({ disabled: [] });
    expect(agentApi.policy).toHaveBeenCalled();
  });
});

describe('what the user pointed at', () => {
  it('is attached once, and comes off again', () => {
    const chip = { id: 'c1', kind: 'cell' as const, label: 'Cell 1' };
    state().attach(chip);
    state().attach(chip);
    expect(state().attached).toEqual([chip]);
    state().detach('c1');
    expect(state().attached).toEqual([]);
  });
});

describe('the assistant stopping', () => {
  it('ends what it was doing', () => {
    state().send('hello');
    emit('approval', { callId: 'k1', name: 'add_cell', arguments: {}, preview: '' });
    const status: AgentStatus = { state: 'error', error: 'the assistant stopped', node: null, models: [], busy: false, env: [] };
    emit('status', status);
    expect(state().busy).toBe(false);
    expect(state().approvals).toEqual([]);
    // The message the user sent is still there.
    expect(state().messages).toHaveLength(1);
  });
});
