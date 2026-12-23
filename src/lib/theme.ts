// Theme preference. The theme follows the OS until the user picks one.

export type ThemePref = 'system' | 'light' | 'dark';

export interface Prefs {
  theme: ThemePref;
}

const KEY = 'analyzer-prefs-v1';
const THEMES: ThemePref[] = ['system', 'light', 'dark'];

export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      return { theme: THEMES.includes(saved.theme) ? saved.theme : 'system' };
    }
  } catch {
    // Storage can be unavailable; the default is fine.
  }
  return { theme: 'system' };
}

export function applyPrefs(prefs: Prefs): void {
  const root = document.documentElement;
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', prefs.theme);
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Not being able to remember the choice is not worth reporting.
  }
}
