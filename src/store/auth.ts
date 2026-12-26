// Who is signed in. The backend holds the session; this mirrors it.

import { create } from 'zustand';

import { errorText } from '../lib/errors';
import { api } from '../lib/ipc';
import type { ProfileInput, Session } from '../lib/types';

interface AuthState {
  session: Session | null;
  /** Whether the backend has been asked who is signed in yet. */
  checked: boolean;
  init: () => Promise<void>;
  /** Each of these resolves with what went wrong, or with null when it worked. */
  signIn: (email: string, password: string, remember: boolean) => Promise<string | null>;
  register: (name: string, email: string, password: string, remember: boolean) => Promise<string | null>;
  signOut: () => Promise<string | null>;
  /** Removes an account whose password is lost, so it can be created again. */
  resetAccount: (email: string) => Promise<string | null>;
  saveProfile: (profile: ProfileInput) => Promise<string | null>;
  changePassword: (current: string, next: string) => Promise<string | null>;
  deleteAccount: () => Promise<string | null>;
}

/** Runs a call that answers with the session, and says what went wrong when it does not. */
async function attempt(work: () => Promise<Session | void>): Promise<string | null> {
  try {
    const session = await work();
    if (session) useAuth.setState({ session });
    return null;
  } catch (err) {
    return errorText(err);
  }
}

export const useAuth = create<AuthState>()((set) => ({
  session: null,
  checked: false,

  init: async () => {
    try {
      set({ session: await api.currentSession() });
    } catch {
      // The backend could not be asked; the sign-in screen will say so if it stays that way.
    }
    set({ checked: true });
  },

  signIn: (email, password, remember) => attempt(() => api.login(email, password, remember)),
  register: (name, email, password, remember) => attempt(() => api.register(name, email, password, remember)),

  signOut: async () => {
    let problem: string | null = null;
    try {
      await api.logout();
    } catch (err) {
      problem = errorText(err);
    }
    // The session ends here whatever the backend said; the problem is for the caller to show.
    set({ session: null });
    return problem;
  },

  resetAccount: (email) => attempt(() => api.resetAccount(email)),
  saveProfile: (profile) => attempt(() => api.saveProfile(profile)),
  changePassword: (current, next) => attempt(() => api.changePassword(current, next)),

  deleteAccount: async () => {
    const problem = await attempt(() => api.deleteAccount());
    if (!problem) set({ session: null });
    return problem;
  },
}));
