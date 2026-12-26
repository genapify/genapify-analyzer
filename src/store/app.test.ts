// The pages over the workspace, and whose preferences are shown.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from './app';
import { useAuth } from './auth';

vi.mock('../lib/ipc', () => ({ api: {} }));

const KEY = 'analyzer-prefs-v1';
const root = document.documentElement;
const state = () => useApp.getState();
const session = (id: string) => ({
  account: { id, name: 'Ada Lovelace', email: `${id}@example.com`, role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
});

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('data-theme');
  root.style.removeProperty('--code');
  useAuth.setState({ session: null, checked: true });
  useApp.setState({ page: null, prefs: { theme: 'system', codeSize: 12, lineNumbers: false } });
});

describe('a page', () => {
  it('opens over the workspace, and closes again', () => {
    state().openPage('profile');
    expect(state().page).toBe('profile');
    state().openPage('general');
    expect(state().page).toBe('general');
    state().closePage();
    expect(state().page).toBeNull();
  });

  it('is closed when there is none', () => {
    state().closePage();
    expect(state().page).toBeNull();
  });
});

describe('the preferences in effect', () => {
  it('are the ones an account has, and take effect when it is shown', () => {
    localStorage.setItem(`${KEY}:a1`, JSON.stringify({ theme: 'dark', codeSize: 14, lineNumbers: true }));
    state().showPrefsFor('a1');
    expect(state().prefs).toEqual({ theme: 'dark', codeSize: 14, lineNumbers: true });
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--code')).toBe('14px');
  });

  it('follow whoever is signed in', () => {
    localStorage.setItem(`${KEY}:a1`, JSON.stringify({ theme: 'dark', codeSize: 14, lineNumbers: true }));
    localStorage.setItem(`${KEY}:a2`, JSON.stringify({ theme: 'light', codeSize: 16, lineNumbers: false }));
    state().showPrefsFor('a1');
    state().showPrefsFor('a2');
    expect(state().prefs).toEqual({ theme: 'light', codeSize: 16, lineNumbers: false });
    expect(root.dataset.theme).toBe('light');
    state().showPrefsFor(undefined);
    expect(state().prefs).toEqual({ theme: 'system', codeSize: 12, lineNumbers: false });
    expect(root.hasAttribute('data-theme')).toBe(false);
  });

  it('keep a change for the account that is signed in', () => {
    useAuth.setState({ session: session('a1') });
    state().setPrefs({ theme: 'dark' });
    state().setPrefs({ codeSize: 15 });
    expect(state().prefs).toEqual({ theme: 'dark', codeSize: 15, lineNumbers: false });
    expect(localStorage.getItem(`${KEY}:a1`)).toBe(JSON.stringify({ theme: 'dark', codeSize: 15, lineNumbers: false }));
    expect(root.dataset.theme).toBe('dark');
  });

  it('keep nothing for an account that is not signed in', () => {
    state().setPrefs({ theme: 'dark' });
    expect(state().prefs.theme).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
    expect(localStorage.length).toBe(0);
  });
});
