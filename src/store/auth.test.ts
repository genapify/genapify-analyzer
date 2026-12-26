// Who is signed in, as the store mirrors the backend.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { Account, Session } from '../lib/types';
import { useAuth } from './auth';

vi.mock('../lib/ipc', () => ({
  api: {
    currentSession: vi.fn(),
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    resetAccount: vi.fn(),
    saveProfile: vi.fn(),
    changePassword: vi.fn(),
    deleteAccount: vi.fn(),
  },
}));

const account = (email: string, over: Partial<Account> = {}): Account => ({
  id: `id-${email}`,
  name: 'Ada Lovelace',
  email,
  role: '',
  bio: '',
  color: 0,
  avatar: null,
  created_at: 1,
  last_seen: 2,
  password_changed_at: 1,
  ...over,
});
const session = (email: string, since = 10): Session => ({ account: account(email), since });
const state = () => useAuth.getState();

beforeEach(() => {
  useAuth.setState({ session: null, checked: false });
});

describe('the session', () => {
  it('is read once, and the app is told when it has been', async () => {
    vi.mocked(api.currentSession).mockResolvedValue(session('ada@example.com'));
    await state().init();
    expect(state().session?.account.email).toBe('ada@example.com');
    expect(state().checked).toBe(true);
  });

  it('is nobody when the backend cannot be asked', async () => {
    vi.mocked(api.currentSession).mockRejectedValue(new Error('no backend'));
    await state().init();
    expect(state().session).toBeNull();
    expect(state().checked).toBe(true);
  });
});

describe('signing in', () => {
  it('takes the session the backend gives', async () => {
    vi.mocked(api.login).mockResolvedValue(session('ada@example.com'));
    expect(await state().signIn('ada@example.com', 'ada-password-1', true)).toBeNull();
    expect(api.login).toHaveBeenCalledWith('ada@example.com', 'ada-password-1', true);
    expect(state().session?.account.email).toBe('ada@example.com');
  });

  it('says what went wrong, and stays signed out', async () => {
    vi.mocked(api.login).mockRejectedValue(new Error('Error: That email and password do not match an account on this Mac.'));
    expect(await state().signIn('ada@example.com', 'wrong', false)).toBe('That email and password do not match an account on this Mac.');
    expect(state().session).toBeNull();
  });

  it('creating an account signs it in at once', async () => {
    vi.mocked(api.register).mockResolvedValue(session('eve@example.com'));
    expect(await state().register('Eve', 'eve@example.com', 'eve-password-1', false)).toBeNull();
    expect(api.register).toHaveBeenCalledWith('Eve', 'eve@example.com', 'eve-password-1', false);
    expect(state().session?.account.email).toBe('eve@example.com');
  });
});

describe('signing out', () => {
  it('ends the session', async () => {
    useAuth.setState({ session: session('ada@example.com') });
    vi.mocked(api.logout).mockResolvedValue(undefined);
    expect(await state().signOut()).toBeNull();
    expect(state().session).toBeNull();
  });

  it('ends it even when the backend does not hear, and says so', async () => {
    useAuth.setState({ session: session('ada@example.com') });
    vi.mocked(api.logout).mockRejectedValue(new Error('gone'));
    expect(await state().signOut()).toBe('gone');
    expect(state().session).toBeNull();
  });
});

describe('the account itself', () => {
  it('is saved with the session the backend sends back', async () => {
    useAuth.setState({ session: session('ada@example.com') });
    const saved = { account: account('ada@example.com', { name: 'Ada L.', role: 'Data analyst' }), since: 10 };
    vi.mocked(api.saveProfile).mockResolvedValue(saved);
    const profile = { name: 'Ada L.', email: 'ada@example.com', role: 'Data analyst', bio: '', color: 0, avatar: null };
    expect(await state().saveProfile(profile)).toBeNull();
    expect(api.saveProfile).toHaveBeenCalledWith(profile);
    expect(state().session).toEqual(saved);
  });

  it('keeps the session when saving the profile fails', async () => {
    const before = session('ada@example.com');
    useAuth.setState({ session: before });
    vi.mocked(api.saveProfile).mockRejectedValue(new Error('Another account already uses this email.'));
    expect(await state().saveProfile({ name: 'Ada', email: 'eve@example.com', role: '', bio: '', color: 0, avatar: null })).toBe('Another account already uses this email.');
    expect(state().session).toBe(before);
  });

  it('changes the password, and is left signed in', async () => {
    const before = session('ada@example.com');
    useAuth.setState({ session: before });
    vi.mocked(api.changePassword).mockResolvedValue(undefined);
    expect(await state().changePassword('ada-password-1', 'a new password')).toBeNull();
    expect(api.changePassword).toHaveBeenCalledWith('ada-password-1', 'a new password');
    vi.mocked(api.changePassword).mockRejectedValue(new Error('The current password is not right.'));
    expect(await state().changePassword('wrong', 'a new password')).toBe('The current password is not right.');
    expect(state().session).toBe(before);
  });

  it('is gone when it is deleted', async () => {
    useAuth.setState({ session: session('ada@example.com') });
    vi.mocked(api.deleteAccount).mockResolvedValue(undefined);
    expect(await state().deleteAccount()).toBeNull();
    expect(state().session).toBeNull();
  });

  it('stays when deleting it fails', async () => {
    const before = session('ada@example.com');
    useAuth.setState({ session: before });
    vi.mocked(api.deleteAccount).mockRejectedValue(new Error('This account no longer exists.'));
    expect(await state().deleteAccount()).toBe('This account no longer exists.');
    expect(state().session).toBe(before);
  });

  it('is removed by email when its password is lost, and that signs nobody in', async () => {
    vi.mocked(api.resetAccount).mockResolvedValue(undefined);
    expect(await state().resetAccount('ada@example.com')).toBeNull();
    expect(api.resetAccount).toHaveBeenCalledWith('ada@example.com');
    expect(state().session).toBeNull();
  });
});
