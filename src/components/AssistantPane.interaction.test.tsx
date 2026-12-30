// The assistant's pane as the user drives it: typing, pointing with @,
// permitting an operation, answering a question, steering a turn.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentApi } from '../lib/agent-ipc';
import type { CatalogItem, Cell, NotebookView, Project } from '../lib/types';
import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { emit, resetListeners } from '../test/agent-mock';
import { AssistantPane } from './AssistantPane';

vi.mock('../lib/agent-ipc', async () => ({ agentApi: (await import('../test/agent-mock')).makeAgentApi() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function cell(id: string, source: string): Cell {
  return { id, kind: 'sql', name: id, source, chart: null, state: 'ok', reason: null, problem: null, error: null, outputs_rev: 0, duration_ms: 1 };
}

function draw() {
  return act(async () => {
    root.render(<AssistantPane onCollapse={() => undefined} />);
  });
}

function find<T extends Element>(selector: string): T {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`nothing matches ${selector}`);
  return element;
}

function all(selector: string): Element[] {
  return Array.from(container.querySelectorAll(selector));
}

/** Types into a field the way a person does, so React sees the change. */
async function type(selector: string, text: string): Promise<void> {
  const field = find<HTMLTextAreaElement | HTMLInputElement>(selector);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
  await act(async () => {
    setter?.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(selector: string, key: string, init: KeyboardEventInit = {}): Promise<void> {
  const field = find(selector);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
}

async function click(selector: string, label?: string): Promise<void> {
  const button = all(selector).find((element) => !label || element.textContent === label);
  if (!button) throw new Error(`no ${selector} saying ${label ?? 'anything'}`);
  await act(async () => {
    (button as HTMLElement).click();
  });
}

beforeEach(async () => {
  resetListeners();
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
    sessions: [],
    sessionId: null,
  });
  useApp.setState({
    nb: { name: 'demo', cells: [cell('c1', 'SELECT 1'), cell('c2', 'SELECT 2')] } as unknown as NotebookView,
    catalog: [{ name: 'orders', kind: 'table', rows: 12, database: null }] as CatalogItem[],
    project: { path: '/p', name: 'p', notebooks: [], files: [{ name: 'sales.parquet', path: 'sales.parquet', size: 1, view: 'sales' }], connections: [] } as Project,
  });
  await useAgent.getState().listen();
  await draw();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('pointing with @', () => {
  it('lists the cells, tables and files as the user types', async () => {
    await type('textarea', 'what is in @');
    expect(find('.mentions').getAttribute('role')).toBe('listbox');
    const labels = all('.mention').map((option) => option.textContent);
    expect(labels).toEqual(['Cell 1', 'Cell 2', 'orders', 'sales.parquet', 'Notebook']);
  });

  it('narrows the list, and the arrows move through it', async () => {
    await type('textarea', '@');
    await press('textarea', 'ArrowDown');
    expect(find('.mention[aria-selected="true"]').textContent).toBe('Cell 2');
    await type('textarea', '@sal');
    expect(all('.mention').map((option) => option.textContent)).toEqual(['sales.parquet']);
  });

  it('takes the chosen one and leaves the rest of the sentence', async () => {
    await type('textarea', 'what is in @ord');
    await press('textarea', 'Enter');
    expect(container.querySelector('.mentions')).toBeNull();
    expect(find<HTMLTextAreaElement>('textarea').value).toBe('what is in ');
    expect(find('.chip').textContent).toContain('orders');
    // Enter picked from the list; it did not send the message.
    expect(agentApi.prompt).not.toHaveBeenCalled();
  });

  it('goes away on Escape without taking anything', async () => {
    await type('textarea', '@');
    await press('textarea', 'Escape');
    expect(container.querySelector('.mentions')).toBeNull();
    expect(find<HTMLTextAreaElement>('textarea').value).toBe('@');
    expect(all('.chip')).toHaveLength(0);
  });

  it('does not open in the middle of a word', async () => {
    await type('textarea', 'mail@');
    expect(container.querySelector('.mentions')).toBeNull();
  });

  it('does not take a candidate of an input method for a choice', async () => {
    await type('textarea', '@');
    await press('textarea', 'Enter', { keyCode: 229 });
    expect(container.querySelector('.mentions')).not.toBeNull();
    expect(all('.chip')).toHaveLength(0);
  });
});

describe('a turn', () => {
  it('is sent with what the user pointed at, and answers', async () => {
    await type('textarea', '@');
    await press('textarea', 'Enter');
    await type('textarea', 'what is this');
    await press('textarea', 'Enter');
    expect(agentApi.prompt).toHaveBeenCalledWith('what is this', [{ id: 'c1', kind: 'cell', label: 'Cell 1' }]);
    expect(all('.chip')).toHaveLength(0);

    await act(async () => emit('delta', { requestId: 'r1', text: 'A table of one.' }));
    expect(container.textContent).toContain('A table of one.');
    await act(async () => emit('done', { requestId: 'r1' }));
    expect(find('.agentstate').textContent).toBe('ready');
  });

  it('is steered while it works, and can be stopped', async () => {
    await type('textarea', 'count the rows');
    await press('textarea', 'Enter');
    expect(find('button[type="submit"]').textContent).toBe('Steer');

    await type('textarea', 'by region instead');
    await press('textarea', 'Enter');
    expect(agentApi.steer).toHaveBeenCalledWith('by region instead');
    expect(container.textContent).toContain('You said, while it was working:');

    await click('button[aria-label="Stop"]');
    expect(agentApi.abort).toHaveBeenCalled();
  });

  it('is not sent while an input method is choosing a character', async () => {
    await type('textarea', '你好');
    // The press that commits a candidate arrives as Enter; only the key code says what it was.
    await press('textarea', 'Enter', { keyCode: 229 });
    await press('textarea', 'Enter', { isComposing: true });
    expect(agentApi.prompt).not.toHaveBeenCalled();
    expect(find<HTMLTextAreaElement>('textarea').value).toBe('你好');

    // The next Enter, with nothing being composed, sends it.
    await press('textarea', 'Enter');
    expect(agentApi.prompt).toHaveBeenCalledWith('你好', []);
  });

  it('shows a failure in the words the backend chose', async () => {
    await act(async () => emit('error', { requestId: 'r1', message: 'The provider is limiting requests.', kind: 'rate_limit' }));
    expect(find('.msg.error').textContent).toContain('The provider is limiting requests.');
  });
});

describe('what the assistant waits for', () => {
  it('is permitted, or refused', async () => {
    await act(async () =>
      emit('approval', { callId: 'k1', name: 'add_cell', arguments: { kind: 'sql', source: 'SELECT 1' }, preview: 'Add a sql cell:\n\nSELECT 1' }),
    );
    expect(container.textContent).toContain('Add a sql cell');
    await click('.approval-actions .btn', 'Do it');
    expect(agentApi.approve).toHaveBeenCalledWith('k1', true);
    expect(container.querySelector('.approval')).toBeNull();
  });

  it('is refused when the user says no', async () => {
    await act(async () => emit('approval', { callId: 'k2', name: 'delete_cell', arguments: { id: 'c1' }, preview: 'Delete cell 1' }));
    await click('.approval-actions .btn', "Don't do it");
    expect(agentApi.approve).toHaveBeenCalledWith('k2', false);
  });

  it('is answered with one of the answers offered', async () => {
    await act(async () => emit('question', { callId: 'q1', question: 'Which region?', options: ['North', 'West'] }));
    await click('.question-options .btn', 'North');
    expect(agentApi.answer).toHaveBeenCalledWith('q1', 'North');
    expect(container.querySelector('.question')).toBeNull();
  });

  it('is answered in the user\'s own words', async () => {
    await act(async () => emit('question', { callId: 'q2', question: 'Which region?', options: [] }));
    await type('.question-input input', 'the West');
    await press('.question-input input', 'Enter');
    expect(agentApi.answer).toHaveBeenCalledWith('q2', 'the West');
  });

  it('is not answered while an input method is choosing a character', async () => {
    await act(async () => emit('question', { callId: 'q3', question: 'Which region?', options: [] }));
    await type('.question-input input', 'the West');
    await press('.question-input input', 'Enter', { keyCode: 229 });
    expect(agentApi.answer).not.toHaveBeenCalled();
  });
});

describe('conversations', () => {
  it('lists what was had, opens one, and starts another', async () => {
    useAgent.setState({ sessions: [{ id: 's1', title: 'the first one', updated: Math.floor(Date.now() / 1000), messages: 2 }], sessionId: 's1' });
    await draw();
    await click('button[aria-label="Conversations"]');
    // The list opens above everything, in a portal of its own.
    const list = document.querySelector('.sessions');
    expect(list?.textContent).toContain('the first one');
    expect(list?.textContent).toContain('just now');

    await act(async () => {
      (Array.from(document.querySelectorAll<HTMLElement>('.session-open')).find((b) => b.textContent?.includes('the first one')) as HTMLElement).click();
    });
    expect(agentApi.openSession).toHaveBeenCalledWith('s1');
    // Choosing one closes the list.
    expect(document.querySelector('.sessions')).toBeNull();

    await click('button[aria-label="Conversations"]');
    await act(async () => {
      (document.querySelector('.session-new') as HTMLElement).click();
    });
    expect(agentApi.newSession).toHaveBeenCalled();
  });
});
