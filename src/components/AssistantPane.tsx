import { useState, type FormEvent } from 'react';
import { ChevronRight, FileText, Table2 } from 'lucide-react';

import { useApp } from '../store/app';
import { ColumnHeader, IconButton } from './ui';

interface Message {
  role: 'user' | 'bot';
  text: string;
}

const REPLY = 'Agents are not connected yet. This panel is a preview, so nothing was sent to a model.';

/** The chat shell. It shows what an agent would see, and echoes, until agents arrive. */
export function AssistantPane({ onCollapse }: { onCollapse: () => void }) {
  const nb = useApp((s) => s.nb);
  const activePin = useApp((s) => s.activePin);
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState('');

  const send = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    setMessages((all) => [...all, { role: 'user', text: trimmed }, { role: 'bot', text: REPLY }]);
    setText('');
  };

  return (
    <div className="pane">
      <ColumnHeader title="Assistant">
        <span className="tag">preview</span>
        <IconButton label="Collapse Assistant" onClick={onCollapse}>
          <ChevronRight size={14} strokeWidth={1.5} />
        </IconButton>
      </ColumnHeader>

      <div className="pane-body chat">
        <div className="chips">
          <span className="chip">
            <FileText size={12} strokeWidth={1.5} />
            {nb ? `${nb.name}, ${nb.cells.length} cells` : 'No notebook'}
          </span>
          {activePin && (
            <span className="chip">
              <Table2 size={12} strokeWidth={1.5} />
              Pinned: {activePin}
            </span>
          )}
        </div>
        {messages.length === 0 && <p className="hint">An agent will be able to read this notebook, write cells and run them. For now this panel only echoes.</p>}
        {messages.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            {m.text}
          </div>
        ))}
      </div>

      <form className="composer" onSubmit={send}>
        <textarea
          value={text}
          rows={2}
          placeholder="Ask about the notebook"
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(e);
            }
          }}
        />
        <button className="btn primary" type="submit">
          Send
        </button>
      </form>
    </div>
  );
}
