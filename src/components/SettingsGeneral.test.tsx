// How Analyzer looks and reads.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { mount } from '../test/page';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { SettingsGeneral } from './SettingsGeneral';
import { Toasts } from './Toasts';

vi.mock('../lib/ipc', () => ({ api: { clearRecent: vi.fn() } }));

const session = {
  account: { id: 'a1', name: 'Ada Lovelace', email: 'ada@example.com', role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
};

const root = document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('data-theme');
  root.style.removeProperty('--code');
  useAuth.setState({ session, checked: true });
  useApp.setState({ prefs: { theme: 'system', codeSize: 12, lineNumbers: false }, recent: ['/a', '/b'], toasts: [] });
});

const draw = (page: ReturnType<typeof mount>) => page.draw(<><SettingsGeneral /><Toasts /></>);

describe('the general settings', () => {
  it('show what is set', async () => {
    const page = mount();
    await draw(page);
    expect(page.find('h1').textContent).toBe('General');
    expect(page.texts('.srow-label > span, .srow-label > label')).toEqual(['Appearance', 'Code size', 'Line numbers', 'Recent projects']);
    expect(page.texts('[aria-pressed="true"]')).toEqual(['System', '12']);
    expect(page.find('[role="switch"]').getAttribute('aria-checked')).toBe('false');
    expect(page.texts('.srow-value')).toEqual(['2 remembered']);
    expect(page.find<HTMLButtonElement>('.srow .btn').disabled).toBe(false);
  });

  it('change the theme, and put it into effect at once', async () => {
    const page = mount();
    await draw(page);
    await page.press('Light');
    expect(useApp.getState().prefs.theme).toBe('light');
    expect(root.dataset.theme).toBe('light');
    expect(page.texts('[aria-pressed="true"]')).toEqual(['Light', '12']);
    await page.press('Dark');
    expect(root.dataset.theme).toBe('dark');
    await page.press('System');
    expect(useApp.getState().prefs.theme).toBe('system');
    expect(root.hasAttribute('data-theme')).toBe(false);
  });

  it('change the size of code, which the cells take from the page', async () => {
    const page = mount();
    await draw(page);
    await page.press('16');
    expect(useApp.getState().prefs.codeSize).toBe(16);
    expect(root.style.getPropertyValue('--code')).toBe('16px');
    await page.press('13');
    expect(root.style.getPropertyValue('--code')).toBe('13px');
  });

  it('turn line numbers on and off', async () => {
    const page = mount();
    await draw(page);
    await page.click('[role="switch"]');
    expect(useApp.getState().prefs.lineNumbers).toBe(true);
    expect(page.find('[role="switch"]').getAttribute('aria-checked')).toBe('true');
    await page.click('[role="switch"]');
    expect(useApp.getState().prefs.lineNumbers).toBe(false);
  });

  it('keep what was chosen for the account that is signed in', async () => {
    const page = mount();
    await draw(page);
    await page.press('Dark');
    await page.press('14');
    await page.click('[role="switch"]');
    expect(localStorage.getItem('analyzer-prefs-v1:a1')).toBe(JSON.stringify({ theme: 'dark', codeSize: 14, lineNumbers: true }));
  });

  it('forget the recent projects', async () => {
    vi.mocked(api.clearRecent).mockResolvedValue([]);
    const page = mount();
    await draw(page);
    await page.press('Clear');
    expect(api.clearRecent).toHaveBeenCalledTimes(1);
    expect(useApp.getState().recent).toEqual([]);
    expect(page.texts('.srow-value')).toEqual(['0 remembered']);
    expect(page.find<HTMLButtonElement>('.srow .btn').disabled).toBe(true);
    expect(page.screen.texts('.toast')).toEqual(['Recent projects cleared']);
  });

  it('say when the recent projects could not be forgotten, and keep them', async () => {
    vi.mocked(api.clearRecent).mockRejectedValue(new Error('Error: the settings file is not writable'));
    const page = mount();
    await draw(page);
    await page.press('Clear');
    expect(useApp.getState().recent).toEqual(['/a', '/b']);
    expect(page.texts('.srow-value')).toEqual(['2 remembered']);
    expect(page.find<HTMLButtonElement>('.srow .btn').disabled).toBe(false);
    expect(page.screen.texts('.toast')).toEqual(['the settings file is not writable']);
    expect(page.screen.find('.toast').className).toContain('error');
  });

  it('say one project is remembered', async () => {
    useApp.setState({ recent: ['/a'] });
    const page = mount();
    await draw(page);
    expect(page.texts('.srow-value')).toEqual(['1 remembered']);
  });
});
