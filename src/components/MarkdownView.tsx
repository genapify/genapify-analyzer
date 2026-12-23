import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { Cell } from '../lib/types';
import { useDraft } from '../lib/useDraft';

/** Prose is rendered, in the serif, until it is clicked. */
export function MarkdownView({ cell }: { cell: Cell }) {
  const { draft, change, flush } = useDraft(cell.id, cell.source);
  const [editing, setEditing] = useState(false);

  const done = () => {
    flush();
    setEditing(false);
  };

  if (editing) {
    return (
      <textarea
        className="md-edit"
        autoFocus
        value={draft}
        aria-label="Markdown source"
        onChange={(e) => change(e.target.value)}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            done();
          }
        }}
      />
    );
  }
  return (
    <div
      className="md md-view"
      tabIndex={0}
      role="button"
      aria-label="Edit markdown"
      onClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') setEditing(true);
      }}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{draft}</ReactMarkdown>
    </div>
  );
}
