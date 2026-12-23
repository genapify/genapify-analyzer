import { useMemo, useRef } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { python } from '@codemirror/lang-python';
import { PostgreSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { search } from '@codemirror/search';
import { Prec } from '@codemirror/state';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

import { enterCell } from '../lib/cells';
import type { Cell } from '../lib/types';
import { useDraft } from '../lib/useDraft';
import { useApp } from '../store/app';

// The editor takes its colours from the app's tokens, so it follows the theme.
const base = EditorView.theme({
  '&': { fontFamily: 'var(--mono)', fontSize: 'var(--code)', color: 'var(--ink)', backgroundColor: 'transparent' },
  '.cm-content': { padding: 'var(--pad) 12px', lineHeight: '1.6', caretColor: 'var(--accent)' },
  '.cm-line': { padding: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'var(--accent-soft) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--hover)', outline: '1px solid var(--line-2)' },
  '.cm-placeholder': { color: 'var(--ink-3)' },
  '.cm-tooltip': { backgroundColor: 'var(--page)', border: '1px solid var(--line-2)', borderRadius: 'var(--radius)', color: 'var(--ink)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--ink)' },
});

const highlight = (keyword: string) =>
  HighlightStyle.define([
    { tag: t.keyword, color: keyword, fontWeight: '500' },
    { tag: [t.string, t.special(t.string)], color: 'var(--str)' },
    { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--ink-3)', fontStyle: 'italic' },
    { tag: [t.number, t.bool, t.null], color: 'var(--str)' },
    { tag: t.operator, color: 'var(--ink-2)' },
  ]);

/** From the first or last line, an arrow key moves to the cell above or below. */
function leave(view: EditorView, step: -1 | 1): boolean {
  const { from, to } = view.state.selection.main;
  if (from !== to) return false;
  const line = view.state.doc.lineAt(from).number;
  if (step < 0 ? line !== 1 : line !== view.state.doc.lines) return false;
  const cell = view.dom.closest<HTMLElement>('.cell');
  const target = document.querySelector<HTMLElement>(`.cell[data-index="${Number(cell?.dataset.index ?? -1) + step}"]`);
  if (!target) return false;
  target.scrollIntoView({ block: 'nearest' });
  enterCell(target);
  return true;
}

/** Escape leaves the editor for the cell itself, where the arrows walk the notebook. */
function toCell(view: EditorView): boolean {
  if (view.dom.querySelector('.cm-tooltip-autocomplete')) return false;
  view.contentDOM.blur();
  view.dom.closest<HTMLElement>('.cell')?.focus();
  return true;
}

export function CodeEditor({ cell, onRun, onNext }: { cell: Cell; onRun: () => void; onNext: () => void }) {
  const { draft, change, flush } = useDraft(cell.id, cell.source);
  const schema = useApp((s) => s.schema);
  const isSql = cell.kind === 'sql';

  // Keep the key handlers stable so typing does not rebuild the editor.
  const handlers = useRef({ onRun, onNext, flush });
  handlers.current = { onRun, onNext, flush };

  const extensions = useMemo(() => {
    const ext = [
      base,
      EditorView.lineWrapping,
      // No panel and no keys: the notebook's own find box drives this, and every editor shows the same matches.
      search({ top: false }),
      placeholder(isSql ? 'Write SQL' : 'Write Python'),
      syntaxHighlighting(highlight(isSql ? 'var(--sql)' : 'var(--py)')),
      Prec.high(
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              handlers.current.flush();
              handlers.current.onRun();
              return true;
            },
          },
          {
            key: 'Shift-Enter',
            run: () => {
              handlers.current.flush();
              handlers.current.onNext();
              return true;
            },
          },
          { key: 'Escape', run: toCell },
          { key: 'ArrowUp', run: (view) => leave(view, -1) },
          { key: 'ArrowDown', run: (view) => leave(view, 1) },
        ]),
      ),
    ];
    if (isSql) ext.push(sql({ dialect: PostgreSQL, schema: { main: schema }, upperCaseKeywords: true }));
    else ext.push(python());
    return ext;
  }, [isSql, schema]);

  // A stable object: the editor is reconfigured whenever this one changes identity, which would be on every keystroke.
  const basicSetup = useMemo(
    () => ({
      lineNumbers: false,
      foldGutter: false,
      highlightActiveLine: false,
      highlightSelectionMatches: false,
      autocompletion: true,
      bracketMatching: true,
      closeBrackets: true,
      indentOnInput: true,
      searchKeymap: false,
    }),
    [],
  );

  return (
    <CodeMirror
      className="code"
      value={draft}
      onChange={change}
      onBlur={flush}
      extensions={extensions}
      theme="none"
      basicSetup={basicSetup}
    />
  );
}
