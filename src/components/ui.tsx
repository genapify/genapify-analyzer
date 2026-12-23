// Small shared pieces.

import type { ReactNode } from 'react';

import { formatDuration } from '../lib/format';
import type { Cell, CellState } from '../lib/types';

/** The state mark. Each state has its own shape as well as its own colour. */
export function Glyph({ state }: { state: CellState }) {
  return <i className={`glyph g-${state}`} aria-hidden="true" />;
}

export function stateText(cell: Cell): string {
  switch (cell.state) {
    case 'ok':
      return formatDuration(cell.duration_ms) || 'ok';
    case 'stale':
      return `stale, ${cell.reason ?? 'edited'}`;
    case 'running':
      return 'running';
    case 'queued':
      return 'queued';
    case 'never':
      return 'not run';
    case 'error':
      return 'error';
    case 'blocked':
      return cell.reason ?? 'blocked';
  }
}

export function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button className="iconbtn" type="button" onClick={onClick} aria-label={label} title={label}>
      {children}
    </button>
  );
}

/** The one way the app says it is waiting for something. */
export function Loading({ label }: { label: string }) {
  return (
    <p className="loading" role="status">
      <i className="glyph g-run" aria-hidden="true" />
      {label}
    </p>
  );
}

export function ColumnHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="colhead">
      {title}
      <span className="sp" />
      {children}
    </div>
  );
}

/** Joins a folder and a file name with the separator the folder already uses. */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

export function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
