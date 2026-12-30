import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, Clock, Code, Files, FileText, Plus, Settings2, Square, Table2, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { cellAttachment } from '../lib/ask';
import type { AgentApproval, AgentAttachment, AgentQuestion } from '../lib/types';
import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import { AgentSettingsDialog } from './AgentSettings';
import { Popover } from './Popover';
import { ColumnHeader, IconButton } from './ui';

/** The chip's icon, by what it points at. */
function attachmentIcon(kind: AgentAttachment['kind']) {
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

/** The "@" the user is in the middle of typing, with what they have typed after it. */
function mentionQuery(draft: string): { at: number; query: string } | null {
  const at = draft.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(draft[at - 1])) return null;
  const query = draft.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { at, query };
}

/**
 * Whether a key press is the input method choosing a character rather than the user
 * pressing a key. On WebKit the press that commits a candidate arrives as Enter with
 * `isComposing` already false, so only the key code says what it was.
 */
function composing(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}

/** How long ago, in a few words. */
function when(seconds: number): string {
  const ago = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (ago < 60) return 'just now';
  if (ago < 3600) return `${Math.floor(ago / 60)} min ago`;
  if (ago < 86400) return `${Math.floor(ago / 3600)} h ago`;
  if (ago < 86400 * 7) return `${Math.floor(ago / 86400)} days ago`;
  return new Date(seconds * 1000).toLocaleDateString();
}

/** A tool the assistant is running. */
function ToolCard({ name }: { name: string }) {
  return (
    <div className="toolcard">
      <span className="toolname">{name}</span>
      <span className="sp" />
      <i className="glyph g-run" aria-hidden="true" />
    </div>
  );
}

/** An operation that is waiting for the user to permit it. */
function ApprovalCard({ approval, onAnswer }: { approval: AgentApproval; onAnswer: (approved: boolean) => void }) {
  const lines = Object.entries(approval.arguments)
    .filter(([key]) => key !== 'source' && key !== 'contents' && key !== 'spec')
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return (
    <div className="approval">
      <div className="approval-head">
        <span className="toolname">{approval.name}</span>
        <span className="sp" />
        <span className="hint">needs your permission</span>
      </div>
      {approval.preview && <pre className="approval-args">{approval.preview}</pre>}
      {lines.length > 0 && <pre className="approval-args">{lines.join('\n')}</pre>}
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

/** A question the assistant is waiting for the user to answer. */
function QuestionCard({ question, onAnswer }: { question: AgentQuestion; onAnswer: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <div className="approval question">
      <div className="approval-head">
        <span className="toolname">The assistant asks</span>
      </div>
      <p className="question-text">{question.question}</p>
      {question.options.length > 0 && (
        <div className="question-options">
          {question.options.map((option) => (
            <button key={option} className="btn" type="button" onClick={() => onAnswer(option)}>
              {option}
            </button>
          ))}
        </div>
      )}
      <div className="question-input">
        <input
          value={text}
          placeholder="Your answer"
          aria-label="Your answer"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composing(e)) {
              e.preventDefault();
              onAnswer(text);
            }
          }}
        />
        <button className="btn primary" type="button" disabled={!text.trim()} onClick={() => onAnswer(text)}>
          Answer
        </button>
      </div>
      <div className="approval-actions">
        <button className="link" type="button" onClick={() => onAnswer('')}>
          Don't answer
        </button>
      </div>
    </div>
  );
}

/** The conversations had in this project, and a way to start another. */
function Conversations({ onClose }: { onClose: () => void }) {
  const sessions = useAgent((s) => s.sessions);
  const sessionId = useAgent((s) => s.sessionId);
  const openSession = useAgent((s) => s.openSession);
  const deleteSession = useAgent((s) => s.deleteSession);
  const newSession = useAgent((s) => s.newSession);
  return (
    <div className="sessions">
      <div className="sessions-head">Conversations</div>
      {sessions.length === 0 && <p className="hint">Nothing has been said in this project yet.</p>}
      {sessions.map((session) => (
        <div key={session.id} className={`session ${session.id === sessionId ? 'current' : ''}`}>
          <button
            type="button"
            className="session-open"
            title={session.title}
            onClick={() => {
              void openSession(session.id);
              onClose();
            }}
          >
            <span className="session-title">{session.title}</span>
            <span className="session-when">{when(session.updated)}</span>
          </button>
          <button
            type="button"
            className="iconbtn"
            aria-label={`Forget "${session.title}"`}
            title="Forget it"
            onClick={() => void deleteSession(session.id)}
          >
            <X size={12} strokeWidth={1.5} />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn session-new"
        onClick={() => {
          void newSession();
          onClose();
        }}
      >
        <Plus size={12} strokeWidth={2} />
        New conversation
      </button>
    </div>
  );
}

/** The chat shell. The conversation, the tools, and what is waiting for the user. */
export function AssistantPane({ onCollapse }: { onCollapse: () => void }) {
  const status = useAgent((s) => s.status);
  const messages = useAgent((s) => s.messages);
  const tools = useAgent((s) => s.tools);
  const approval = useAgent((s) => s.approvals[0]);
  const question = useAgent((s) => s.questions[0]);
  const draft = useAgent((s) => s.draft);
  const attached = useAgent((s) => s.attached);
  const busy = useAgent((s) => s.busy);
  const send = useAgent((s) => s.send);
  const steer = useAgent((s) => s.steer);
  const stop = useAgent((s) => s.stop);
  const approve = useAgent((s) => s.approve);
  const answer = useAgent((s) => s.answer);
  const setDraft = useAgent((s) => s.setDraft);
  const attach = useAgent((s) => s.attach);
  const detach = useAgent((s) => s.detach);

  const nb = useApp((s) => s.nb);
  const catalog = useApp((s) => s.catalog);
  const project = useApp((s) => s.project);

  const [showSettings, setShowSettings] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [chosen, setChosen] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // Keep the newest message in view.
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [messages, tools, approval, question]);

  // What "@" can point at, narrowed by what has been typed after it.
  const mention = mentionQuery(draft);
  const options = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.toLowerCase();
    const all: AgentAttachment[] = [];
    (nb?.cells ?? []).forEach((cell, index) => all.push(cellAttachment(cell, index)));
    for (const item of catalog) all.push({ id: item.name, kind: 'table', label: item.name });
    for (const file of project?.files ?? []) all.push({ id: file.path, kind: 'file', label: file.name });
    all.push({ id: 'notebook', kind: 'notebook', label: 'Notebook' });
    return all.filter((item) => item.label.toLowerCase().includes(query)).slice(0, 8);
  }, [mention?.query, nb, catalog, project]);

  const mentionsOpen = !!mention && !dismissed && options.length > 0;

  useEffect(() => {
    setChosen(0);
  }, [mention?.query]);

  const mentioning = !!mention;
  useEffect(() => {
    if (!mentioning) setDismissed(false);
  }, [mentioning]);

  const pick = (option: AgentAttachment) => {
    if (!mention) return;
    setDraft(draft.slice(0, mention.at) + draft.slice(mention.at + 1 + mention.query.length));
    attach(option);
    setDismissed(false);
    textRef.current?.focus();
  };

  const submit = () => {
    const body = draft.trim();
    if (!body) return;
    if (busy) void steer(body);
    else void send();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Choosing a candidate is not sending the message, and not picking a mention.
    if (composing(e)) return;
    if (mentionsOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setChosen((was) => (was + 1) % options.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setChosen((was) => (was - 1 + options.length) % options.length);
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(options[chosen] ?? options[0]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(true);
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const state = status?.state ?? 'stopped';
  const label = state === 'online' ? (busy ? 'working' : 'ready') : state === 'error' ? 'stopped' : 'not started';

  return (
    <div className="pane">
      <ColumnHeader title="Assistant">
        <span className={`agentstate ${state}`}>{label}</span>
        <Popover label="Conversations" trigger={<Clock size={14} strokeWidth={1.5} />} triggerClassName="iconbtn">
          {(close) => <Conversations onClose={close} />}
        </Popover>
        <IconButton label="Assistant settings" onClick={() => setShowSettings(true)}>
          <Settings2 size={14} strokeWidth={1.5} />
        </IconButton>
        <IconButton label="Collapse Assistant" onClick={onCollapse}>
          <ChevronRight size={14} strokeWidth={1.5} />
        </IconButton>
      </ColumnHeader>

      <div className="pane-body chat" ref={bodyRef}>
        {messages.length === 0 && !question && (
          <div className="agentempty">
            <p>Ask about the notebook, the data in the project, or what to do next.</p>
            {nb && <p className="hint">{nb.name} is open, with {nb.cells.length} cells.</p>}
            <p className="hint">Type @ to point at a cell, a table or a file.</p>
            {state !== 'online' && <p className="hint">The assistant starts with your first message.</p>}
          </div>
        )}

        {messages.map((m) => {
          if (m.role === 'assistant') {
            if (!m.text) return null;
            return (
              <div key={m.id} className="msg bot">
                <div className="md md-view agenttext">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.text}</ReactMarkdown>
                </div>
              </div>
            );
          }
          return (
            <div key={m.id} className={`msg ${m.role === 'user' ? 'user' : 'error'}`}>
              {m.steered && <span className="hint">You said, while it was working:</span>}
              {m.text}
            </div>
          );
        })}

        {tools.map((tool) => (
          <ToolCard key={tool.callId} name={tool.name} />
        ))}

        {approval && <ApprovalCard approval={approval} onAnswer={(ok) => void approve(ok)} />}
        {question && <QuestionCard question={question} onAnswer={(text) => void answer(text)} />}
      </div>

      <form
        className="composer agent-composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {mentionsOpen && (
          <div className="mentions" role="listbox" aria-label="Point at something">
            {options.map((option, index) => (
              <button
                key={`${option.kind}-${option.id}`}
                type="button"
                role="option"
                aria-selected={index === chosen}
                className={`mention ${index === chosen ? 'chosen' : ''}`}
                onMouseEnter={() => setChosen(index)}
                onClick={() => pick(option)}
              >
                {attachmentIcon(option.kind)}
                {option.label}
              </button>
            ))}
          </div>
        )}

        {attached.length > 0 && (
          <div className="chips attached">
            {attached.map((item) => (
              <span key={`${item.kind}-${item.id}`} className="chip">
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
            ref={textRef}
            value={draft}
            rows={2}
            placeholder={
              busy
                ? 'Tell the assistant what to do instead'
                : attached.length
                  ? `Ask about ${attached.map((a) => a.label).join(', ')}`
                  : 'Ask about the notebook'
            }
            aria-label="Message"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {busy && (
            <button className="btn icon" type="button" onClick={() => void stop()} aria-label="Stop" title="Stop">
              <Square size={11} strokeWidth={2} />
            </button>
          )}
          <button className="btn primary" type="submit" disabled={!draft.trim()}>
            {busy ? 'Steer' : 'Send'}
          </button>
        </div>
      </form>

      {showSettings && <AgentSettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}
