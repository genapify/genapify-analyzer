import { useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { acceptCompletion } from '@codemirror/autocomplete';
import { indentLess, indentMore } from '@codemirror/commands';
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

interface EditorProps {
  cell: Cell;
  onRun: () => void;
  onNext: () => void;
}

export function CodeEditor({ cell, onRun, onNext, autoFocus }: EditorProps & { autoFocus?: boolean }) {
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
          // Tab indents, after taking a completion if one is open. Escape is the way out, and then Tab moves focus on.
          { key: 'Tab', run: (view) => acceptCompletion(view) || indentMore(view), shift: indentLess },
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
  // It changes when the preference does, and then every editor is set up again.
  const lineNumbers = useApp((s) => s.prefs.lineNumbers);
  const basicSetup = useMemo(
    () => ({
      lineNumbers,
      foldGutter: false,
      highlightActiveLine: false,
      highlightSelectionMatches: false,
      autocompletion: true,
      bracketMatching: true,
      closeBrackets: true,
      indentOnInput: true,
      searchKeymap: false,
    }),
    [lineNumbers],
  );

  return (
    <CodeMirror
      className="code"
      autoFocus={autoFocus}
      value={draft}
      onChange={change}
      onBlur={flush}
      extensions={extensions}
      theme="none"
      basicSetup={basicSetup}
    />
  );
}

/**
 * Shows a cell's code as plain text until the cell comes near the viewport or
 * is clicked, and mounts the real editor then. A long notebook only pays for
 * the editors that are in view; once mounted, an editor stays.
 */
export function LazyEditor(props: EditorProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  // The caret goes into the editor when the user asked for it, not when it merely scrolled into view.
  const [wanted, setWanted] = useState(false);
  const active = useApp((s) => s.activeCell === props.cell.id);
  const open = () => {
    setWanted(true);
    setMounted(true);
  };

  useEffect(() => {
    if (mounted) return;
    if (active) {
      setMounted(true);
      return;
    }
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setMounted(true);
      },
      { root: document.getElementById('nb-body'), rootMargin: '600px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [mounted, active]);

  if (mounted) return <CodeEditor {...props} autoFocus={wanted} />;
  return (
    <div ref={ref} className="code ghost" tabIndex={0} role="textbox" aria-label="Code" aria-readonly onClick={open} onFocus={open}>
      {props.cell.source}
    </div>
  );
}
