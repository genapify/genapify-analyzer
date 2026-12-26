// Preferences, and whose they are.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyPrefs, CODE_SIZES, loadPrefs, type Prefs } from './theme';

const KEY = 'analyzer-prefs-v1';
const DEFAULTS: Prefs = { theme: 'system', codeSize: 12, lineNumbers: false };
const chosen: Prefs = { theme: 'dark', codeSize: 14, lineNumbers: true };
const root = document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('data-theme');
  root.style.removeProperty('--code');
});

describe('the preferences', () => {
  it('start from the defaults', () => {
    expect(loadPrefs()).toEqual(DEFAULTS);
    expect(loadPrefs('a1')).toEqual(DEFAULTS);
    expect(CODE_SIZES).toEqual([12, 13, 14, 15, 16]);
  });

  it('put the theme and the size of code into effect', () => {
    applyPrefs(chosen);
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--code')).toBe('14px');
    applyPrefs({ ...chosen, theme: 'light', codeSize: 16 });
    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--code')).toBe('16px');
    applyPrefs(DEFAULTS);
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(root.style.getPropertyValue('--code')).toBe('12px');
  });

  it('are kept for an account, and read back for it', () => {
    applyPrefs(chosen, 'a1');
    expect(localStorage.getItem(`${KEY}:a1`)).toBe(JSON.stringify(chosen));
    expect(loadPrefs('a1')).toEqual(chosen);
    expect(loadPrefs('a2')).toEqual(DEFAULTS);
  });

  it('are kept for nobody when nobody is signed in', () => {
    applyPrefs(chosen);
    expect(localStorage.length).toBe(0);
  });

  it('go to the first account that has none of its own, and to no other', () => {
    localStorage.setItem(KEY, JSON.stringify(chosen));
    expect(loadPrefs('a1')).toEqual(chosen);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(localStorage.getItem(`${KEY}:a1`)).toBe(JSON.stringify(chosen));
    expect(loadPrefs('a2')).toEqual(DEFAULTS);
  });

  it('are shown as they were while nobody is signed in, and stay as they were', () => {
    localStorage.setItem(KEY, JSON.stringify(chosen));
    expect(loadPrefs()).toEqual(chosen);
    expect(loadPrefs()).toEqual(chosen);
    expect(localStorage.getItem(KEY)).toBe(JSON.stringify(chosen));
  });

  it('take what is right from what was kept, and the default for the rest', () => {
    localStorage.setItem(`${KEY}:a1`, JSON.stringify({ theme: 'blue', codeSize: 99, lineNumbers: 'yes' }));
    expect(loadPrefs('a1')).toEqual(DEFAULTS);
    localStorage.setItem(`${KEY}:a1`, JSON.stringify({ theme: 'light', codeSize: 15 }));
    expect(loadPrefs('a1')).toEqual({ theme: 'light', codeSize: 15, lineNumbers: false });
    localStorage.setItem(`${KEY}:a1`, 'not json');
    expect(loadPrefs('a1')).toEqual(DEFAULTS);
  });

  it('fall back to the defaults when storage cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage is denied');
    });
    expect(loadPrefs()).toEqual(DEFAULTS);
    expect(loadPrefs('a1')).toEqual(DEFAULTS);
  });

  it('still take effect when they cannot be kept', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage is full');
    });
    expect(() => applyPrefs(chosen, 'a1')).not.toThrow();
    expect(root.dataset.theme).toBe('dark');
  });
});
