// Signing out: what is asked, what is closed, and what is left behind.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { signOut } from './actions';
import { useDialog } from './dialog';
import { api } from './ipc';
import type { NotebookTab, NotebookView } from './types';

vi.mock('./ipc', () => ({ api: { saveAll: vi.fn(), closeNotebook: vi.fn(), logout: vi.fn() } }));

const tab = (name: string, over: Partial<NotebookTab> = {}): NotebookTab => ({ path: `/p/${name}.analyzer`, name, dirty: false, ...over });

const view = (tabs: NotebookTab[], seq: number): NotebookView => ({
  path: tabs[0]?.path ?? null,
  name: tabs[0]?.name ?? 'Untitled',
  dirty: tabs.some((t) => t.dirty),
  seq,
  cells: [],
  edges: [],
  stale: 0,
  running: false,
  tabs,
  active: 0,
  undo: null,
  redo: null,
});

const session = {
  account: { id: 'a1', name: 'Ada Lovelace', email: 'ada@example.com', role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
};

/** The tabs as the backend answers: one fewer each time, and an untitled notebook when none are left. */
function backend(tabs: NotebookTab[]): void {
  let seq = 10;
  vi.mocked(api.closeNotebook).mockImplementation(async (index) => {
    const left = (useApp.getState().nb?.tabs ?? []).filter((_, i) => i !== index);
    return view(left.length ? left : [tab('Untitled', { path: null })], ++seq);
  });
  vi.mocked(api.saveAll).mockImplementation(async () => view((useApp.getState().nb?.tabs ?? []).map((t) => ({ ...t, dirty: false })), ++seq));
  vi.mocked(api.logout).mockResolvedValue(undefined);
  useApp.setState({ nb: view(tabs, 1), page: 'general', toasts: [] });
}

const question = () => useDialog.getState().question?.question;
const closed = () => vi.mocked(api.closeNotebook).mock.calls.map(([index]) => index);

beforeEach(() => {
  useAuth.setState({ session, checked: true });
  useDialog.setState({ question: null, namePrompt: null, form: null, sheet: false });
});

describe('signing out', () => {
  it('closes every notebook from the last to the first, leaves the page, and ends the session', async () => {
    backend([tab('a'), tab('b'), tab('c')]);
    await signOut();
    expect(closed()).toEqual([2, 1, 0]);
    expect(api.saveAll).not.toHaveBeenCalled();
    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().session).toBeNull();
    expect(useApp.getState().page).toBeNull();
    expect(useApp.getState().nb?.tabs.map((t) => t.name)).toEqual(['Untitled']);
    expect(useApp.getState().toasts).toEqual([]);
  });

  it('asks about unsaved notebooks, and saves them when asked to', async () => {
    backend([tab('a'), tab('b', { dirty: true })]);
    const done = signOut();
    await vi.waitFor(() => expect(question()).toBeDefined());
    expect(question()).toEqual({
      title: 'b has unsaved changes',
      body: 'Signing out closes every open notebook.',
      actions: [
        { id: 'save', label: 'Save all', kind: 'primary', disabled: false },
        { id: 'discard', label: "Don't save", kind: 'danger' },
      ],
      cancel: 'Cancel',
    });
    expect(api.closeNotebook).not.toHaveBeenCalled();
    useDialog.getState().answer('save');
    await done;
    expect(api.saveAll).toHaveBeenCalledTimes(1);
    expect(closed()).toEqual([1, 0]);
    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().session).toBeNull();
  });

  it('discards them when asked not to save', async () => {
    backend([tab('a', { dirty: true })]);
    const done = signOut();
    await vi.waitFor(() => expect(question()).toBeDefined());
    useDialog.getState().answer('discard');
    await done;
    expect(api.saveAll).not.toHaveBeenCalled();
    expect(closed()).toEqual([0]);
    expect(useAuth.getState().session).toBeNull();
  });

  it('does nothing when the question is called off', async () => {
    backend([tab('a', { dirty: true })]);
    const done = signOut();
    await vi.waitFor(() => expect(question()).toBeDefined());
    useDialog.getState().answer('cancel');
    await done;
    expect(api.closeNotebook).not.toHaveBeenCalled();
    expect(api.logout).not.toHaveBeenCalled();
    expect(useAuth.getState().session).not.toBeNull();
    expect(useApp.getState().page).toBe('general');
    expect(useApp.getState().nb?.tabs).toHaveLength(1);
  });

  it('does not offer to save a notebook that has no file', async () => {
    backend([tab('Untitled', { path: null, dirty: true }), tab('b', { dirty: true })]);
    const done = signOut();
    await vi.waitFor(() => expect(question()).toBeDefined());
    expect(question()).toMatchObject({
      title: '2 notebooks have unsaved changes',
      body: 'Signing out closes every open notebook. One of them has no file yet, so it cannot be saved.',
      actions: [{ id: 'save', disabled: true }, { id: 'discard' }],
    });
    useDialog.getState().answer('discard');
    await done;
    expect(api.saveAll).not.toHaveBeenCalled();
    expect(useAuth.getState().session).toBeNull();
  });

  it('stops when saving fails', async () => {
    backend([tab('a', { dirty: true })]);
    vi.mocked(api.saveAll).mockRejectedValue(new Error('Error: the disk is full'));
    const done = signOut();
    await vi.waitFor(() => expect(question()).toBeDefined());
    useDialog.getState().answer('save');
    await done;
    expect(api.closeNotebook).not.toHaveBeenCalled();
    expect(api.logout).not.toHaveBeenCalled();
    expect(useAuth.getState().session).not.toBeNull();
    expect(useApp.getState().toasts.map((t) => t.text)).toEqual(['the disk is full']);
  });

  it('stops when a notebook cannot be closed', async () => {
    backend([tab('a'), tab('b'), tab('c')]);
    vi.mocked(api.closeNotebook).mockImplementation(async (index) => {
      if (index === 1) throw new Error('no such notebook');
      return view([tab('Untitled', { path: null })], 20);
    });
    await signOut();
    expect(closed()).toEqual([2, 1]);
    expect(api.logout).not.toHaveBeenCalled();
    expect(useAuth.getState().session).not.toBeNull();
    expect(useApp.getState().toasts.map((t) => t.text)).toEqual(['no such notebook']);
  });

  it('ends the session even when the backend does not hear, and says so', async () => {
    backend([tab('a')]);
    vi.mocked(api.logout).mockRejectedValue(new Error('gone'));
    await signOut();
    expect(useAuth.getState().session).toBeNull();
    expect(useApp.getState().toasts.map((t) => t.text)).toEqual(['gone']);
  });
});
