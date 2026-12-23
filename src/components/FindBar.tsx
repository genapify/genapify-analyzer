// Cmd+F: one search across every cell of the notebook.

import { useEffect, useRef } from 'react';
import { SearchQuery, setSearchQuery } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

import type { Match } from '../lib/find';
import { useApp } from '../store/app';

/** Scrolls to a match and selects it, without taking focus from the find box. */
function reveal(match: Match): void {
  const cell = document.getElementById(`cell-${match.cellId}`);
  if (!cell) return;
  cell.scrollIntoView({ block: 'center' });
  const view = EditorView.findFromDOM(cell);
  if (view) {
    view.dispatch({ selection: { anchor: match.from, head: match.to }, scrollIntoView: true });
    return;
  }
  cell.querySelector<HTMLTextAreaElement>('textarea')?.setSelectionRange(match.from, match.to);
}

export function FindBar() {
  const find = useApp((s) => s.find);
  const setQuery = useApp((s) => s.setFindQuery);
  const step = useApp((s) => s.stepFind);
  const close = useApp((s) => s.closeFind);
  const cells = useApp((s) => s.nb?.cells);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const { open, query, matches, index } = find;
  const current = matches[index];

  useEffect(() => {
    if (!open) return;
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    input.current?.select();
    return () => previous.current?.focus();
  }, [open]);

  // Every editor shows the matches as it draws them; the find box itself is not one.
  useEffect(() => {
    if (!open) return;
    const search = new SearchQuery({ search: query });
    document.querySelectorAll<HTMLElement>('.cell .cm-editor').forEach((el) => EditorView.findFromDOM(el)?.dispatch({ effects: setSearchQuery.of(search) }));
  }, [open, query, cells]);

  useEffect(() => {
    if (open && current) reveal(current);
  }, [open, current?.cellId, current?.from, current?.to]);

  if (!open) return null;

  return (
    <div className="findbar" role="search" aria-label="Find in notebook">
      <Search size={13} strokeWidth={1.5} aria-hidden="true" />
      <input
        ref={input}
        value={query}
        placeholder="Find in notebook"
        aria-label="Find"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
          }
        }}
      />
      <span className="find-count num" role="status">
        {query ? (matches.length ? `${index + 1} of ${matches.length}` : 'No results') : ''}
      </span>
      <button type="button" className="iconbtn" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}>
        <ChevronUp size={14} strokeWidth={1.5} />
      </button>
      <button type="button" className="iconbtn" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}>
        <ChevronDown size={14} strokeWidth={1.5} />
      </button>
      <button type="button" className="iconbtn" aria-label="Close find" onClick={close}>
        <X size={14} strokeWidth={1.5} />
      </button>
    </div>
  );
}
