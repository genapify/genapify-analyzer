import { useMemo, useRef } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { python } from '@codemirror/lang-python';
import { PostgreSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

import { isDark } from '../lib/theme';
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

export function CodeEditor({ cell, onRun, onNext }: { cell: Cell; onRun: () => void; onNext: () => void }) {
  const { draft, change, flush } = useDraft(cell.id, cell.source);
  const schema = useApp((s) => s.schema);
  const dark = useApp((s) => isDark(s.prefs.theme));
  const isSql = cell.kind === 'sql';

  // Keep the key handlers stable so typing does not rebuild the editor.
  const handlers = useRef({ onRun, onNext, flush });
  handlers.current = { onRun, onNext, flush };

  const extensions = useMemo(() => {
    const ext = [
      base,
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
        ]),
      ),
    ];
    if (isSql) ext.push(sql({ dialect: PostgreSQL, schema: { main: schema }, upperCaseKeywords: true }));
    else ext.push(python());
    return ext;
  }, [isSql, schema, dark]);

  return (
    <CodeMirror
      className="code"
      value={draft}
      onChange={change}
      onBlur={flush}
      extensions={extensions}
      theme="none"
      basicSetup={{
        lineNumbers: false,
        foldGutter: false,
        highlightActiveLine: false,
        highlightSelectionMatches: false,
        autocompletion: true,
        bracketMatching: true,
        closeBrackets: true,
        indentOnInput: true,
        searchKeymap: false,
      }}
    />
  );
}
