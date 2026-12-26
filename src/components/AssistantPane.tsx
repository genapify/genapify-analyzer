import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight, Code, Files, FileText, Settings2, Square, Table2, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { AgentSettingsDialog } from './AgentSettings';
import { ColumnHeader, IconButton } from './ui';

/** The chip's icon, by what it points at. */
function attachmentIcon(kind: string) {
  switch (kind) {
    case 'cell':
      return <Code size={12} strokeWidth={1.5} />;
    case 'cells':
      return <Files size={12} strokeWidth={1.5} />;
    case 'table':
      return <Table2 size={12} strokeWidth={1.5} />;
    default:
      return <FileText size={12} strokeWidth={1.5} />;
  }
}

/** A tool the assistant is running. */
function ToolCard({ name }: { name: string }) {
  return (
    <div className="toolcard">
      <span className="sp" />
      <span className="toolname">{name}</span>
      <span className="sp" />
      <span className="glyph g-run" aria-hidden="true" />
    </div>
  );
}

/** An operation that is waiting for the user to permit it. */
function ApprovalCard({
  name,
  arguments: args,
  preview,
  onAnswer,
}: {
  name: string;
  arguments: Record<string, unknown>;
  preview: string;
  onAnswer: (approved: boolean) => void;
}) {
  const lines = Object.entries(args)
    .filter(([key]) => key !== 'source' && key !== 'contents' && key !== 'spec')
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return (
    <div className="approval">
      <div className="approval-head">
        <span className="toolname">{name}</span>
      </div>
      {preview && <pre className="approval-args">{preview}</pre>}
      {lines.length > 0 && (
        <pre className="approval-args">
          {lines.join('\n')}
        </pre>
      )}
      <div className="approval-actions">
        <button className="btn" type="button" onClick={() => onAnswer(false)}>
          Don't do it
        </button>
        <button className="btn primary" type="button" onClick={() => onAnswer(true)}>
          Do it
        </button>
      </div>
    </div>
  );
}

/** The chat shell. The conversation, the tools, and the writes waiting for the user. */
export function AssistantPane({ onCollapse }: { onCollapse: () => void }) {
  const status = useAgent((s) => s.status);
  const messages = useAgent((s) => s.messages);
  const tools = useAgent((s) => s.tools);
  const approval = useAgent((s) => s.approval);
  const draft = useAgent((s) => s.draft);
  const attached = useAgent((s) => s.attached);
  const busy = useAgent((s) => s.busy);
  const send = useAgent((s) => s.send);
  const stop = useAgent((s) => s.stop);
  const approve = useAgent((s) => s.approve);
  const setDraft = useAgent((s) => s.setDraft);
  const detach = useAgent((s) => s.detach);

  const nb = useApp((s) => s.nb);
  const [showSettings, setShowSettings] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Keep the newest message in view.
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [messages, tools]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };

  const state = status?.state ?? 'stopped';
  const label = state === 'online' ? (busy ? 'thinking' : 'ready') : state;

  return (
    <div className="pane">
      <ColumnHeader title="Assistant">
        <span className={`agentstate ${state}`}>{label}</span>
        <IconButton label="Assistant settings" onClick={() => setShowSettings(true)}>
          <Settings2 size={14} strokeWidth={1.5} />
        </IconButton>
        <IconButton label="Collapse Assistant" onClick={onCollapse}>
          <ChevronRight size={14} strokeWidth={1.5} />
        </IconButton>
      </ColumnHeader>

      <div className="pane-body chat" ref={bodyRef}>
        {messages.length === 0 && (
          <div className="agentempty">
            <p>Ask about the notebook, the data in the project, or what to do next.</p>
            {nb && <p className="hint">{nb.name} is open, with {nb.cells.length} cells.</p>}
            {state !== 'online' && (
              <p className="hint">
                The assistant is not running yet. It starts with your first message.
              </p>
            )}
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role === 'user' ? 'user' : m.role === 'error' ? 'error' : 'bot'}`}>
            {m.role === 'assistant' ? (
              m.text ? (
                <div className="md md-view agenttext">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.text}</ReactMarkdown>
                </div>
              ) : null
            ) : (
              m.text
            )}
          </div>
        ))}

        {tools.map((tool) => (
          <ToolCard key={tool.callId} name={tool.name} />
        ))}

        {approval && (
          <ApprovalCard
            name={approval.name}
            arguments={approval.arguments}
            preview={approval.preview ?? ''}
            onAnswer={(ok) => void approve(ok)}
          />
        )}
      </div>

      <form className="composer agent-composer" onSubmit={submit}>
        {attached.length > 0 && (
          <div className="chips attached">
            {attached.map((item) => (
              <span key={item.id} className="chip">
                {attachmentIcon(item.kind)}
                {item.label}
                <button type="button" aria-label={`Remove ${item.label}`} onClick={() => detach(item.id)}>
                  <X size={11} strokeWidth={1.5} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-row">
          <textarea
            value={draft}
            rows={2}
            placeholder={attached.length ? `Ask about ${attached.map((a) => a.label).join(', ')}` : 'Ask about the notebook'}
            aria-label="Message"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <button className="btn" type="button" onClick={() => void stop()} aria-label="Stop">
              <Square size={11} strokeWidth={2} />
            </button>
          ) : (
            <button className="btn primary" type="submit" disabled={!draft.trim()}>
              Send
            </button>
          )}
        </div>
      </form>

      {showSettings && <AgentSettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}
