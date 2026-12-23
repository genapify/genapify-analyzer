// Theme and density preferences. The theme follows the OS until the user picks one.

export type ThemePref = 'system' | 'light' | 'dark';
export type Density = 'compact' | 'comfortable';

export interface Prefs {
  theme: ThemePref;
  density: Density;
}

const KEY = 'analyzer-prefs-v1';
const THEMES: ThemePref[] = ['system', 'light', 'dark'];

export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      return {
        theme: THEMES.includes(saved.theme) ? saved.theme : 'system',
        density: saved.density === 'comfortable' ? 'comfortable' : 'compact',
      };
    }
  } catch {
    // Storage can be unavailable; the defaults are fine.
  }
  return { theme: 'system', density: 'compact' };
}

export function applyPrefs(prefs: Prefs): void {
  const root = document.documentElement;
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', prefs.theme);
  root.setAttribute('data-density', prefs.density);
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Not being able to remember the choice is not worth reporting.
  }
}

export function isDark(theme: ThemePref): boolean {
  return theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
