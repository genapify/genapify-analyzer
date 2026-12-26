// The account's menu, opened from its avatar.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as actions from '../lib/actions';
import type { Session } from '../lib/types';
import { mount } from '../test/page';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { AccountMenu } from './AccountMenu';

vi.mock('../lib/actions', () => ({ signOut: vi.fn() }));

const session: Session = {
  account: { id: 'a1', name: 'Ada Lovelace', email: 'ada@example.com', role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
};

beforeEach(() => {
  useAuth.setState({ session, checked: true });
  useApp.setState({ page: null, paletteOpen: false });
});

describe('the account menu', () => {
  it('is not drawn when nobody is signed in', async () => {
    useAuth.setState({ session: null });
    const page = mount();
    await page.draw(<AccountMenu />);
    expect(page.container.innerHTML).toBe('');
  });

  it('opens from the avatar, and says who is signed in', async () => {
    const page = mount();
    await page.draw(<AccountMenu />);
    const button = page.find('.avatar-btn');
    expect(button.getAttribute('aria-label')).toBe('Account: Ada Lovelace');
    expect(button.textContent).toBe('AL');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await page.click('.avatar-btn');
    expect(page.find('.avatar-btn').getAttribute('aria-expanded')).toBe('true');
    expect(page.screen.find('.menu-head div b').textContent).toBe('Ada Lovelace');
    expect(page.screen.find('.menu-head div span').textContent).toBe('ada@example.com');
    expect(page.screen.texts('.menu-item span')).toEqual(['Profile', 'Settings', 'Sign out']);
    expect(page.screen.all('[role="separator"]')).toHaveLength(1);
    expect(page.screen.find('.menu-item kbd')).not.toBeNull();
  });

  it('goes to the profile, to the settings, and signs out', async () => {
    const page = mount();
    await page.draw(<AccountMenu />);
    await page.click('.avatar-btn');
    await page.screenPress('Profile');
    expect(useApp.getState().page).toBe('profile');
    expect(page.screen.all('.menu')).toHaveLength(0);

    await page.click('.avatar-btn');
    // The item carries its shortcut as well, so it is found by its label.
    await page.run(() => page.screen.byText('.menu-item span', 'Settings').click());
    expect(useApp.getState().page).toBe('general');

    await page.click('.avatar-btn');
    await page.screenPress('Sign out');
    expect(actions.signOut).toHaveBeenCalledTimes(1);
    expect(useApp.getState().page).toBe('general');
  });

  it('closes on Escape, and gives the focus back to the avatar', async () => {
    const page = mount();
    await page.draw(<AccountMenu />);
    await page.click('.avatar-btn');
    await page.screenClick('.menu-item');
    await page.key('Escape');
    expect(page.screen.all('.menu')).toHaveLength(0);
    expect(document.activeElement).toBe(page.find('.avatar-btn'));
  });
});
