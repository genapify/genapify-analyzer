// What the assistant's pane draws, for the states that matter: what is waiting
// for the user, what the user pointed at, and what is not drawn at all.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { AssistantPane } from './AssistantPane';

// React needs to be told that it is being driven by a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

/** Draws the pane with the state as it is now, and gives back its markup. */
async function pane(): Promise<string> {
  await act(async () => {
    root.render(<AssistantPane onCollapse={() => undefined} />);
  });
  return container.innerHTML;
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAgent.setState({
    status: { state: 'online', error: null, node: 'v22', models: [], busy: false, env: [] },
    messages: [],
    tools: [],
    approvals: [],
    questions: [],
    draft: '',
    attached: [],
    busy: false,
  });
  useApp.setState({ nb: null, catalog: [], project: null });
});

describe('the empty pane', () => {
  it('says what it is for, and how to point at something', async () => {
    const html = await pane();
    expect(html).toContain('Ask about the notebook');
    expect(html).toContain('Type @ to point at a cell, a table or a file');
  });

  it('offers to send, not to steer', async () => {
    expect(await pane()).toContain('>Send<');
    expect(await pane()).not.toContain('>Steer<');
  });
});

describe('a conversation', () => {
  it('draws what the user and the assistant said', async () => {
    useAgent.setState({
      messages: [
        { id: '1', role: 'user', text: 'What is in the table?' },
        { id: '2', role: 'assistant', text: 'It has **48 rows**.' },
      ],
    });
    const html = await pane();
    expect(html).toContain('What is in the table?');
    expect(html).toContain('<strong>48 rows</strong>');
  });

  it('does not draw an answer that has nothing in it', async () => {
    useAgent.setState({ messages: [{ id: '2', role: 'assistant', text: '', streaming: true }] });
    expect(await pane()).not.toContain('msg bot');
  });

  it('marks what the user said while the assistant was working', async () => {
    useAgent.setState({ messages: [{ id: '1', role: 'user', text: 'Actually group by region', steered: true }] });
    expect(await pane()).toContain('You said, while it was working:');
  });

  it('shows a failure as one', async () => {
    useAgent.setState({ messages: [{ id: '1', role: 'error', text: 'The provider is limiting requests.', kind: 'rate_limit' }] });
    expect(await pane()).toContain('msg error');
  });
});

describe('while the assistant works', () => {
  it('offers to steer it, and to stop it', async () => {
    useAgent.setState({ busy: true, draft: 'do this instead' });
    const html = await pane();
    expect(html).toContain('>Steer<');
    expect(html).toContain('aria-label="Stop"');
    expect(html).toContain('Tell the assistant what to do instead');
  });

  it('shows the tool it is running', async () => {
    useAgent.setState({ busy: true, tools: [{ callId: 'c', name: 'query', status: 'running' }] });
    expect(await pane()).toContain('query');
  });
});

describe('what is waiting for the user', () => {
  it('shows an operation, what it will do, and the two answers', async () => {
    useAgent.setState({
      approvals: [{ callId: 'k', name: 'add_cell', arguments: { kind: 'sql', source: 'SELECT 1' }, preview: 'Add a sql cell:\n\nSELECT 1' }],
    });
    const html = await pane();
    expect(html).toContain('needs your permission');
    expect(html).toContain('Add a sql cell');
    expect(html).toContain("Don't do it");
    expect(html).toContain('>Do it<');
    // The source is in the preview; it is not listed again as an argument.
    expect(html).not.toContain('source: SELECT 1');
  });

  it('shows a question, the answers to pick from, and a way to say nothing', async () => {
    useAgent.setState({ questions: [{ callId: 'q', question: 'Which region?', options: ['North', 'West'] }] });
    const html = await pane();
    expect(html).toContain('The assistant asks');
    expect(html).toContain('Which region?');
    expect(html).toContain('>North<');
    expect(html).toContain('>West<');
    expect(html).toContain("Don't answer");
  });
});

describe('what the user pointed at', () => {
  it('is drawn as a chip that can be taken off', async () => {
    useAgent.setState({ attached: [{ id: 'c1', kind: 'cell', label: 'Cell 1' }], draft: 'what is this' });
    const html = await pane();
    expect(html).toContain('chips attached');
    expect(html).toContain('Cell 1');
    expect(html).toContain('aria-label="Remove Cell 1"');
    expect(html).toContain('Ask about Cell 1');
  });
});
