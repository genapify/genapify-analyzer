// Whether the dark theme is showing right now.

import { useSyncExternalStore } from 'react';

import { useApp } from '../store/app';

const query = window.matchMedia('(prefers-color-scheme: dark)');
const subscribe = (onChange: () => void) => {
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const systemIsDark = () => query.matches;

/**
 * True when the app is showing its dark theme: the user's choice if there is
 * one, otherwise the system's. Unlike reading the preference alone, this
 * follows the system when it changes, so canvases and charts redraw with the
 * new colours.
 */
export function useDark(): boolean {
  const pref = useApp((s) => s.prefs.theme);
  const system = useSyncExternalStore(subscribe, systemIsDark);
  return pref === 'dark' || (pref === 'system' && system);
}
