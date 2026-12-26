// The sign-in screen: what it asks for, what it refuses, and what it sends.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDialog } from '../lib/dialog';
import { api } from '../lib/ipc';
import type { Session } from '../lib/types';
import { useAuth } from '../store/auth';
import { AuthScreen } from './AuthScreen';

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

// React needs to be told that it is being driven by a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session: Session = {
  account: { id: 'a1', name: 'Ada Lovelace', email: 'ada@example.com', role: '', bio: '', color: 0, avatar: null, created_at: 1, last_seen: 2, password_changed_at: 1 },
  since: 10,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const texts = (selector: string) => Array.from(container.querySelectorAll(selector)).map((el) => el.textContent?.trim() ?? '');
const heading = () => find('h2')?.textContent?.trim();
const errors = () => texts('.f-error');

/** Types into a field the way a person would, so React sees the change. */
async function type(autocomplete: string, value: string) {
  const input = find<HTMLInputElement>(`input[autocomplete="${autocomplete}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === label)!;
  await act(async () => button.click());
}

async function submit() {
  await act(async () => find<HTMLButtonElement>('button[type="submit"]')!.click());
}

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAuth.setState({ session: null, checked: true });
  useDialog.setState({ question: null, namePrompt: null, form: null, sheet: false });
  await act(async () => {
    root.render(<AuthScreen />);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('signing in', () => {
  it('sends what was typed, and keeps the person signed in', async () => {
    vi.mocked(api.login).mockResolvedValue(session);
    await type('username', 'ada@example.com');
    await type('current-password', 'ada-password-1');
    await submit();
    expect(api.login).toHaveBeenCalledWith('ada@example.com', 'ada-password-1', true);
    expect(useAuth.getState().session).toEqual(session);
  });

  it('does not keep the person signed in when they untick it', async () => {
    vi.mocked(api.login).mockResolvedValue(session);
    await act(async () => find<HTMLInputElement>('input[type="checkbox"]')!.click());
    await type('username', 'ada@example.com');
    await type('current-password', 'ada-password-1');
    await submit();
    expect(api.login).toHaveBeenCalledWith('ada@example.com', 'ada-password-1', false);
  });

  it('says which fields are empty, puts the caret in the first, and sends nothing', async () => {
    await submit();
    expect(errors()).toEqual(['Enter an email address, like name@example.com.', 'Enter your password.']);
    expect(document.activeElement?.getAttribute('autocomplete')).toBe('username');
    expect(api.login).not.toHaveBeenCalled();
  });

  it('clears a field once it is right, and keeps the error while it is wrong', async () => {
    await submit();
    await type('username', 'ada@example');
    expect(errors()).toEqual(['Enter an email address, like name@example.com.', 'Enter your password.']);
    await type('username', 'ada@example.com');
    expect(errors()).toEqual(['Enter your password.']);
    await type('current-password', 'ada-password-1');
    expect(errors()).toEqual([]);
  });

  it('shows what the backend refused, without the wrapper the error came in', async () => {
    vi.mocked(api.login).mockRejectedValue(new Error('Error: That email and password do not match an account on this Mac.'));
    await type('username', 'ada@example.com');
    await type('current-password', 'wrong');
    await submit();
    expect(find('.form-error')?.textContent).toBe('That email and password do not match an account on this Mac.');
    expect(useAuth.getState().session).toBeNull();
  });
});

describe('creating an account', () => {
  it('asks for a name as well, and signs the account in', async () => {
    vi.mocked(api.register).mockResolvedValue(session);
    await press('Create an account');
    expect(heading()).toBe('Create your account');
    await type('name', 'Ada Lovelace');
    await type('username', 'ada@example.com');
    await type('new-password', 'ada-password-1');
    await submit();
    expect(api.register).toHaveBeenCalledWith('Ada Lovelace', 'ada@example.com', 'ada-password-1', true);
    expect(useAuth.getState().session).toEqual(session);
  });

  it('wants eight characters, and says how strong they are', async () => {
    await press('Create an account');
    await type('new-password', 'short');
    expect(find('.strength')?.textContent).toBe('Too short');
    await submit();
    expect(errors()).toEqual(['Enter your name.', 'Enter an email address, like name@example.com.', 'Use at least 8 characters.']);
    expect(api.register).not.toHaveBeenCalled();
  });
});

describe('resetting an account', () => {
  it('asks for the email alone, and removes nothing until the question is answered', async () => {
    vi.mocked(api.resetAccount).mockResolvedValue(undefined);
    await press('Forgot password?');
    expect(heading()).toBe('Reset your account');
    await type('username', 'ada@example.com');
    await submit();
    expect(api.resetAccount).not.toHaveBeenCalled();
    expect(useDialog.getState().question?.question).toMatchObject({ title: 'Remove the account ada@example.com?', actions: [{ id: 'remove', kind: 'danger' }] });
    await act(async () => useDialog.getState().answer('remove'));
    expect(api.resetAccount).toHaveBeenCalledWith('ada@example.com');
    // The email is kept, so that the account can be made again with it.
    expect(heading()).toBe('Create your account');
    expect(find<HTMLInputElement>('input[autocomplete="username"]')?.value).toBe('ada@example.com');
    expect(find('.form-notice')?.textContent).toContain('The account was removed');
  });

  it('keeps the account when the question is called off', async () => {
    await press('Forgot password?');
    await type('username', 'ada@example.com');
    await submit();
    await act(async () => useDialog.getState().answer('cancel'));
    expect(api.resetAccount).not.toHaveBeenCalled();
    expect(heading()).toBe('Reset your account');
  });

  it('goes back to signing in, with nothing left in the password field', async () => {
    await type('current-password', 'ada-password-1');
    await press('Forgot password?');
    await press('Back to sign in');
    expect(heading()).toBe('Sign in');
    expect(find<HTMLInputElement>('input[autocomplete="current-password"]')?.value).toBe('');
  });
});
