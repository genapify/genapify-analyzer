// The signed-in account: who they are, their password, and the way out.

import { open } from '@tauri-apps/plugin-dialog';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as actions from '../lib/actions';
import { useDialog } from '../lib/dialog';
import { api } from '../lib/ipc';
import { squarePhoto } from '../lib/photo';
import type { Account } from '../lib/types';
import { mount } from '../test/page';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { AVATAR_COLORS } from './Avatar';
import { ProfilePage } from './ProfilePage';
import { Toasts } from './Toasts';

vi.mock('../lib/ipc', () => ({ api: { saveProfile: vi.fn(), changePassword: vi.fn(), deleteAccount: vi.fn(), readImage: vi.fn() } }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('../lib/photo', () => ({ squarePhoto: vi.fn() }));
vi.mock('../lib/actions', () => ({ signOut: vi.fn() }));

const account: Account = {
  id: 'a1',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  role: 'Data analyst',
  bio: 'Looks at sales.',
  color: 1,
  avatar: null,
  created_at: new Date(2026, 10, 15).getTime() / 1000,
  last_seen: 2,
  password_changed_at: new Date(2026, 11, 14).getTime() / 1000,
};

const NAME = 'input[autocomplete="name"]';
const EMAIL = 'input[autocomplete="username"]';
const ROLE = '.pform:not(.pwform) input:not([autocomplete])';
const ABOUT = 'textarea';
const SAVE = '.pform:not(.pwform) .savebar .btn.primary';
const DISCARD = '.pform:not(.pwform) .savebar .btn:not(.primary)';

const draw = (page: ReturnType<typeof mount>) => page.draw(<><ProfilePage /><Toasts /></>);

beforeEach(() => {
  useAuth.setState({ session: { account, since: Date.now() / 1000 }, checked: true });
  useApp.setState({ toasts: [] });
  useDialog.setState({ question: null, namePrompt: null, form: null, sheet: false });
  vi.mocked(api.saveProfile).mockImplementation(async (profile) => ({ account: { ...account, ...profile }, since: 10 }));
  vi.mocked(api.changePassword).mockResolvedValue(undefined);
  vi.mocked(api.deleteAccount).mockResolvedValue(undefined);
});

describe('the profile', () => {
  it('shows the account as it is saved', async () => {
    const page = mount();
    await draw(page);
    expect(page.find('.pid h1').textContent).toBe('Ada Lovelace');
    expect(page.texts('.pid-text p')).toEqual(['ada@example.com', 'Member since November 2026']);
    expect(page.find<HTMLInputElement>(NAME).value).toBe('Ada Lovelace');
    expect(page.find<HTMLInputElement>(EMAIL).value).toBe('ada@example.com');
    expect(page.find<HTMLInputElement>(ROLE).value).toBe('Data analyst');
    expect(page.find<HTMLTextAreaElement>(ABOUT).value).toBe('Looks at sales.');
    expect(page.find('.pid-avatar .avatar').textContent).toBe('AL');
    expect(page.find('.pid-avatar .avatar').style.getPropertyValue('--av')).toBe(AVATAR_COLORS[1]);
    expect(page.all('.swatch[aria-pressed="true"]')).toHaveLength(1);
    expect(page.find('.swatch:nth-child(2)').getAttribute('aria-pressed')).toBe('true');
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(true);
    expect(page.all(DISCARD)).toHaveLength(0);
    expect(page.texts('h2')).toEqual(['Profile', 'Security', 'Danger']);
    expect(page.texts('.srow-label > span')).toEqual(['Password', 'Session', 'Delete account']);
    expect(page.texts('.srow-label small')[0]).toBe('Last changed 14 December 2026.');
    expect(page.texts('.srow-label small')[1]).toMatch(/^Signed in since \d{2}:\d{2}\. Signing out closes every open notebook\.$/);
  });

  it('saves a change, says so, and shows it as the account', async () => {
    const page = mount();
    await draw(page);
    await page.type(NAME, 'Ada L.');
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(false);
    expect(page.all(DISCARD)).toHaveLength(1);
    await page.press('Save changes');
    expect(api.saveProfile).toHaveBeenCalledWith({ name: 'Ada L.', email: 'ada@example.com', role: 'Data analyst', bio: 'Looks at sales.', color: 1, avatar: null });
    expect(page.screen.texts('.toast')).toEqual(['Profile saved']);
    expect(useAuth.getState().session?.account.name).toBe('Ada L.');
    expect(page.find('.pid h1').textContent).toBe('Ada L.');
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(true);
  });

  it('puts back what was typed when the change is discarded', async () => {
    const page = mount();
    await draw(page);
    await page.type(NAME, 'Someone else');
    await page.type(ABOUT, 'Something else');
    await page.press('Discard');
    expect(page.find<HTMLInputElement>(NAME).value).toBe('Ada Lovelace');
    expect(page.find<HTMLTextAreaElement>(ABOUT).value).toBe('Looks at sales.');
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(true);
    expect(api.saveProfile).not.toHaveBeenCalled();
  });

  it('refuses a name that is empty and an email that is not one, and sends nothing', async () => {
    const page = mount();
    await draw(page);
    await page.type(NAME, '   ');
    await page.press('Save changes');
    expect(page.texts('.pform:not(.pwform) .f-error')).toEqual(['Enter your name.']);
    await page.type(NAME, 'Ada');
    expect(page.all('.pform:not(.pwform) .f-error')).toHaveLength(0);
    await page.type(EMAIL, 'ada@example');
    await page.press('Save changes');
    expect(page.texts('.pform:not(.pwform) .f-error')).toEqual(['Enter an email address, like name@example.com.']);
    expect(api.saveProfile).not.toHaveBeenCalled();
  });

  it('shows what the backend refused, keeps what was typed, and lets it go', async () => {
    vi.mocked(api.saveProfile).mockRejectedValue(new Error('Another account already uses this email.'));
    const page = mount();
    await draw(page);
    await page.type(EMAIL, 'eve@example.com');
    await page.press('Save changes');
    expect(page.find('.pform:not(.pwform) .form-error').textContent).toBe('Another account already uses this email.');
    expect(page.find<HTMLInputElement>(EMAIL).value).toBe('eve@example.com');
    expect(page.find('.pid-text p').textContent).toBe('ada@example.com');
    await page.press('Discard');
    expect(page.all('.pform:not(.pwform) .form-error')).toHaveLength(0);
  });

  it('counts the characters of the description, and keeps the fields to a length', async () => {
    const page = mount();
    await draw(page);
    expect(page.texts('.pform:not(.pwform) .f-hint')).toEqual([
      'You sign in with this.',
      'Optional. For example, Data analyst.',
      '15 of 240 characters.',
      'A small picture, kept with your account on this Mac.',
      'Behind your initials.',
    ]);
    await page.type(ABOUT, 'x'.repeat(10));
    expect(page.texts('.pform:not(.pwform) .f-hint')[2]).toBe('10 of 240 characters.');
    expect(page.find<HTMLTextAreaElement>(ABOUT).maxLength).toBe(240);
    expect(page.find<HTMLInputElement>(ROLE).maxLength).toBe(80);
  });

  it('changes the colour behind the initials', async () => {
    const page = mount();
    await draw(page);
    await page.click('.swatch:nth-child(4)');
    expect(page.find('.swatch:nth-child(4)').getAttribute('aria-pressed')).toBe('true');
    expect(page.all('.swatch[aria-pressed="true"]')).toHaveLength(1);
    expect(page.find('.pid-avatar .avatar').style.getPropertyValue('--av')).toBe(AVATAR_COLORS[3]);
    await page.press('Save changes');
    expect(api.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ color: 3 }));
  });
});

describe('the photo', () => {
  it('is taken from a picture the person chooses, and can be removed again', async () => {
    vi.mocked(open).mockResolvedValue('/Users/ada/photo.png');
    vi.mocked(squarePhoto).mockResolvedValue('data:image/png;base64,AAAA');
    const page = mount();
    await draw(page);
    await page.click('.pid-avatar');
    expect(open).toHaveBeenCalledWith({ title: 'Choose a profile photo', filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] });
    expect(squarePhoto).toHaveBeenCalledWith('/Users/ada/photo.png');
    expect(page.find<HTMLImageElement>('.pid-avatar img').getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(page.texts('.btnrow .btn')).toEqual(['Choose photo', 'Remove']);
    expect(page.texts('.pform:not(.pwform) .f-hint')[4]).toBe('Behind your initials, when there is no photo.');
    // It is a change like any other, and is saved with the rest.
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(false);
    await page.press('Save changes');
    expect(api.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ avatar: 'data:image/png;base64,AAAA' }));
  });

  it('is removed, and the removal is saved', async () => {
    useAuth.setState({ session: { account: { ...account, avatar: 'data:image/png;base64,SAVED' }, since: Date.now() / 1000 }, checked: true });
    const page = mount();
    await draw(page);
    expect(page.find<HTMLImageElement>('.pid-avatar img').getAttribute('src')).toBe('data:image/png;base64,SAVED');
    expect(page.texts('.pform:not(.pwform) .f-hint')[4]).toBe('Behind your initials, when there is no photo.');
    await page.press('Remove');
    expect(page.all('.pid-avatar img')).toHaveLength(0);
    expect(page.texts('.btnrow .btn')).toEqual(['Choose photo']);
    expect(page.texts('.pform:not(.pwform) .f-hint')[4]).toBe('Behind your initials.');
    await page.press('Save changes');
    expect(api.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ avatar: null }));
  });

  it('is left alone when the picker is called off', async () => {
    vi.mocked(open).mockResolvedValue(null);
    const page = mount();
    await draw(page);
    await page.press('Choose photo');
    expect(squarePhoto).not.toHaveBeenCalled();
    expect(page.all('.pid-avatar img')).toHaveLength(0);
    expect(page.find<HTMLButtonElement>(SAVE).disabled).toBe(true);
  });

  it('says when the picture cannot be used', async () => {
    vi.mocked(open).mockResolvedValue('/Users/ada/notes.txt');
    vi.mocked(squarePhoto).mockRejectedValue(new Error('That file is not a picture Analyzer can use.'));
    const page = mount();
    await draw(page);
    await page.press('Choose photo');
    expect(page.find('.pform:not(.pwform) .form-error').textContent).toBe('That file is not a picture Analyzer can use.');
    expect(page.all('.pid-avatar img')).toHaveLength(0);
  });

  it('says when the picker itself fails', async () => {
    vi.mocked(open).mockRejectedValue(new Error('the file dialog is not available'));
    const page = mount();
    await draw(page);
    await page.press('Choose photo');
    expect(page.find('.pform:not(.pwform) .form-error').textContent).toBe('the file dialog is not available');
  });
});

describe('the password', () => {
  it('opens a form of its own, and closes it again', async () => {
    const page = mount();
    await draw(page);
    expect(page.find('.srow .btn').getAttribute('aria-expanded')).toBe('false');
    await page.press('Change password');
    expect(page.find('.srow .btn').getAttribute('aria-expanded')).toBe('true');
    expect(page.find('.pwform input[autocomplete="current-password"]')).not.toBeNull();
    expect(page.find('.pwform input[autocomplete="new-password"]')).not.toBeNull();
    await page.press('Cancel');
    expect(page.all('.pwform')).toHaveLength(0);
    expect(page.find('.srow .btn').getAttribute('aria-expanded')).toBe('false');
  });

  it('wants the current password, and eight characters for the new one', async () => {
    const page = mount();
    await draw(page);
    await page.press('Change password');
    await page.click('.pwform button[type="submit"]');
    expect(page.texts('.pwform .f-error')).toEqual(['Enter your current password.', 'Use at least 8 characters.']);
    expect(api.changePassword).not.toHaveBeenCalled();
  });

  it('says how strong the new password is', async () => {
    const page = mount();
    await draw(page);
    await page.press('Change password');
    await page.type('.pwform input[autocomplete="new-password"]', 'short');
    expect(page.texts('.pwform .strength span')).toEqual(['Too short']);
    await page.type('.pwform input[autocomplete="new-password"]', 'Fourteenchars1');
    expect(page.texts('.pwform .strength span')).toEqual(['Strong']);
  });

  it('shows what the backend refused, and leaves the form open', async () => {
    vi.mocked(api.changePassword).mockRejectedValue(new Error('The current password is not right.'));
    const page = mount();
    await draw(page);
    await page.press('Change password');
    await page.type('.pwform input[autocomplete="current-password"]', 'wrong');
    await page.type('.pwform input[autocomplete="new-password"]', 'a new password');
    await page.click('.pwform button[type="submit"]');
    expect(api.changePassword).toHaveBeenCalledWith('wrong', 'a new password');
    expect(page.find('.pwform .form-error').textContent).toBe('The current password is not right.');
    expect(page.find('.pwform')).not.toBeNull();
  });

  it('is changed, and that is said; the form closes', async () => {
    const page = mount();
    await draw(page);
    await page.press('Change password');
    await page.type('.pwform input[autocomplete="current-password"]', 'ada-password-1');
    await page.type('.pwform input[autocomplete="new-password"]', 'a new password');
    await page.click('.pwform button[type="submit"]');
    expect(api.changePassword).toHaveBeenCalledWith('ada-password-1', 'a new password');
    expect(page.screen.texts('.toast')).toEqual(['Password changed']);
    expect(page.all('.pwform')).toHaveLength(0);
    expect(useAuth.getState().session).not.toBeNull();
  });
});

describe('the session', () => {
  it('says when it began, and signs out', async () => {
    const page = mount();
    await draw(page);
    await page.press('Sign out');
    expect(actions.signOut).toHaveBeenCalledTimes(1);
  });
});

describe('deleting the account', () => {
  it('asks first, and keeps the account when the question is called off', async () => {
    const page = mount();
    await draw(page);
    await page.press('Delete account');
    expect(useDialog.getState().question?.question).toEqual({
      title: 'Delete the account ada@example.com?',
      body: 'Your profile and password are removed from this Mac, and you are signed out. Notebooks, data and projects are not touched.',
      actions: [{ id: 'delete', label: 'Delete account', kind: 'danger' }],
      cancel: 'Keep it',
    });
    await page.run(() => useDialog.getState().answer('cancel'));
    expect(api.deleteAccount).not.toHaveBeenCalled();
    expect(useAuth.getState().session).not.toBeNull();
  });

  it('deletes it when the question is answered, and signs out', async () => {
    const page = mount();
    await draw(page);
    await page.press('Delete account');
    await page.run(() => useDialog.getState().answer('delete'));
    expect(api.deleteAccount).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().session).toBeNull();
    expect(page.screen.texts('.toast')).toEqual(['The account was deleted']);
  });

  it('keeps it when the backend refuses, and says why', async () => {
    vi.mocked(api.deleteAccount).mockRejectedValue(new Error('This account no longer exists.'));
    const page = mount();
    await draw(page);
    await page.press('Delete account');
    await page.run(() => useDialog.getState().answer('delete'));
    expect(useAuth.getState().session).not.toBeNull();
    expect(page.screen.texts('.toast')).toEqual(['This account no longer exists.']);
    expect(page.screen.find('.toast').className).toContain('error');
  });
});
