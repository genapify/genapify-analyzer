// Finding text across every cell of the notebook.

import type { Cell } from './types';

export interface Match {
  cellId: string;
  from: number;
  to: number;
}

/** Every place `query` occurs in a cell's source, in notebook order. The search ignores case. */
export function findMatches(cells: Cell[], query: string): Match[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const matches: Match[] = [];
  for (const cell of cells) {
    const hay = cell.source.toLowerCase();
    for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
      matches.push({ cellId: cell.id, from: at, to: at + needle.length });
    }
  }
  return matches;
}

/**
 * Which match to show after the text changed: the same one if it is still
 * there, otherwise the next one in the same cell, otherwise `fallback` clamped
 * to the matches that exist.
 */
export function keepIndex(matches: Match[], current: Match | undefined, fallback: number): number {
  if (!matches.length) return 0;
  if (!current) return Math.min(fallback, matches.length - 1);
  const same = matches.findIndex((m) => m.cellId === current.cellId && m.from === current.from);
  if (same >= 0) return same;
  const later = matches.findIndex((m) => m.cellId === current.cellId && m.from >= current.from);
  if (later >= 0) return later;
  const any = matches.findIndex((m) => m.cellId === current.cellId);
  return any >= 0 ? any : Math.min(fallback, matches.length - 1);
}
