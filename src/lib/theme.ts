// Preferences. They belong to the account that is signed in.

export type ThemePref = 'system' | 'light' | 'dark';

export interface Prefs {
  theme: ThemePref;
  /** The size of code in cells, in pixels. */
  codeSize: number;
  /** Whether SQL and Python cells show line numbers. */
  lineNumbers: boolean;
}

const KEY = 'analyzer-prefs-v1';
const THEMES: ThemePref[] = ['system', 'light', 'dark'];
export const CODE_SIZES = [12, 13, 14, 15, 16];
const DEFAULTS: Prefs = { theme: 'system', codeSize: 12, lineNumbers: false };

function parse(raw: string | null): Prefs | null {
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw);
    return {
      theme: THEMES.includes(saved.theme) ? saved.theme : DEFAULTS.theme,
      codeSize: CODE_SIZES.includes(saved.codeSize) ? saved.codeSize : DEFAULTS.codeSize,
      lineNumbers: typeof saved.lineNumbers === 'boolean' ? saved.lineNumbers : DEFAULTS.lineNumbers,
    };
  } catch {
    return null;
  }
}

/**
 * The preferences to show. An account has its own; one that has none yet takes the ones the app
 * had before it had accounts, and keeps them. With no account those old ones are shown, and
 * nothing is changed.
 */
export function loadPrefs(accountId?: string): Prefs {
  try {
    if (!accountId) return parse(localStorage.getItem(KEY)) ?? DEFAULTS;
    const key = `${KEY}:${accountId}`;
    const own = parse(localStorage.getItem(key));
    if (own) return own;
    const inherited = parse(localStorage.getItem(KEY));
    if (inherited) {
      localStorage.removeItem(KEY);
      localStorage.setItem(key, JSON.stringify(inherited));
      return inherited;
    }
  } catch {
    // Storage can be unavailable; the defaults are fine.
  }
  return DEFAULTS;
}

/** Puts the preferences into effect, and keeps them for the account when there is one. */
export function applyPrefs(prefs: Prefs, accountId?: string): void {
  const root = document.documentElement;
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', prefs.theme);
  root.style.setProperty('--code', `${prefs.codeSize}px`);
  if (!accountId) return;
  try {
    localStorage.setItem(`${KEY}:${accountId}`, JSON.stringify(prefs));
  } catch {
    // Not being able to remember the choice is not worth reporting.
  }
}
