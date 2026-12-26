// The frame the profile and the settings share.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mount } from '../test/page';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { PageShell } from './PageShell';

// The pages themselves are tested on their own; here it is the frame around them.
vi.mock('./ProfilePage', () => ({ ProfilePage: () => <p data-testid="page">profile</p> }));
vi.mock('./SettingsPage', () => ({ SettingsPage: ({ section }: { section: string }) => <p data-testid="page">{section}</p> }));

const session = {
  account: { id: 'a1', name: 'Ada Lovelace', email: 'ada@example.com', role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
};

beforeEach(() => {
  document.documentElement.removeAttribute('data-theme');
  useAuth.setState({ session, checked: true });
  useApp.setState({ page: null, paletteOpen: false, prefs: { theme: 'system', codeSize: 12, lineNumbers: false } });
});

describe('the page shell', () => {
  it('is not drawn when nobody is signed in', async () => {
    useAuth.setState({ session: null });
    const page = mount();
    await page.draw(<PageShell page="general" />);
    expect(page.container.innerHTML).toBe('');
  });

  it('shows a settings section, and where it is in the list', async () => {
    const page = mount();
    await page.draw(<PageShell page="assistant" />);
    expect(page.find('.crumb b').textContent).toBe('Settings');
    expect(page.find('[data-testid="page"]').textContent).toBe('assistant');
    expect(page.all('.page-main h1')).toHaveLength(0);
    expect(page.texts('.nav-group')).toEqual(['Settings']);
    expect(page.texts('.nav-item')).toEqual(['General', 'Assistant', 'Python', 'About']);
    expect(page.texts('.nav-item[aria-current="page"]')).toEqual(['Assistant']);
    expect(page.find('.nav-account').getAttribute('aria-current')).toBeNull();
    expect(page.find('.nav-account b').textContent).toBe('Ada Lovelace');
    expect(page.find('.nav-account small').textContent).toBe('ada@example.com');
  });

  it('opens the profile from the account at the top of the list', async () => {
    const page = mount();
    await page.draw(<PageShell page="general" />);
    await page.click('.nav-account');
    expect(useApp.getState().page).toBe('profile');
    await page.draw(<PageShell page="profile" />);
    expect(page.find('.crumb b').textContent).toBe('Profile');
    expect(page.find('[data-testid="page"]').textContent).toBe('profile');
    expect(page.find('.nav-account').getAttribute('aria-current')).toBe('page');
    expect(page.all('.nav-item[aria-current="page"]')).toHaveLength(0);
  });

  it('moves between the sections', async () => {
    const page = mount();
    await page.draw(<PageShell page="general" />);
    for (const [label, id] of [['Assistant', 'assistant'], ['Python', 'python'], ['About', 'about'], ['General', 'general']] as const) {
      await page.press(label);
      expect(useApp.getState().page).toBe(id);
    }
  });

  it('goes back to the notebook', async () => {
    const page = mount();
    await page.draw(<PageShell page="about" />);
    await page.press('Notebook');
    expect(useApp.getState().page).toBeNull();
  });

  it('puts the reader on the page as it opens', async () => {
    const page = mount();
    await page.draw(<PageShell page="general" />);
    expect(document.activeElement).toBe(page.find('.page-main'));
    expect(page.find('.page-main').getAttribute('tabindex')).toBe('-1');
  });

  it('offers the commands and the theme, and the account menu', async () => {
    const page = mount();
    await page.draw(<PageShell page="general" />);
    await page.click('[aria-label="Commands"]');
    expect(useApp.getState().paletteOpen).toBe(true);
    await page.click('[aria-label="Switch to dark theme"]');
    expect(useApp.getState().prefs.theme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(page.find('.avatar-btn')).not.toBeNull();
  });
});
