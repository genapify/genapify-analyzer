// The assistant's state: the conversation, the tools it is running, what it is
// waiting for the user to answer, and the conversations that were had before.

import { create } from 'zustand';

import { agentApi } from '../lib/agent-ipc';
import type {
  AgentApproval,
  AgentAttachment,
  AgentMessage,
  AgentPolicy,
  AgentQuestion,
  AgentSession,
  AgentSettings,
  AgentStatus,
  AgentToolCall,
} from '../lib/types';

interface AgentState {
  status: AgentStatus | null;
  settings: AgentSettings | null;
  /** Which tools are turned off for the project that is open. */
  policy: AgentPolicy;
  /** The conversations had in this project, newest first. */
  sessions: AgentSession[];
  /** The conversation in use, when one has been started. */
  sessionId: string | null;
  messages: AgentMessage[];
  /** The tools running now, newest last. */
  tools: AgentToolCall[];
  /** The operations waiting for the user, in the order they were asked for. */
  approvals: AgentApproval[];
  /** The questions waiting for the user, in the order they were asked. */
  questions: AgentQuestion[];
  /** What the user has typed but not sent. */
  draft: string;
  /** What the user pointed at: cells, a table, a file, the notebook. */
  attached: AgentAttachment[];
  /** Whether a turn is in flight. */
  busy: boolean;

  init: () => Promise<void>;
  listen: () => Promise<() => void>;
  /** Puts the pane back to how it is before anything is known. */
  reset: () => void;
  send: (text?: string) => Promise<void>;
  steer: (text: string) => Promise<void>;
  stop: () => Promise<void>;
  approve: (approved: boolean) => Promise<void>;
  answer: (text: string) => Promise<void>;
  setDraft: (text: string) => void;
  attach: (item: AgentAttachment) => void;
  detach: (id: string) => void;
  clearAttachments: () => void;
  refreshSessions: () => Promise<void>;
  newSession: () => Promise<void>;
  openSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  saveSettings: (settings: AgentSettings) => Promise<void>;
  setKey: (provider: string, key: string) => Promise<void>;
  hasKey: () => Promise<boolean>;
  savePolicy: (policy: AgentPolicy) => Promise<void>;
}

let nextId = 0;
const id = () => `m${++nextId}`;

/** A message as the pane shows it. */
function shown(role: string, text: string): AgentMessage {
  return { id: id(), role: role === 'user' ? 'user' : 'assistant', text };
}

/** What the pane knows before anything is loaded. */
type Blank = Pick<
  AgentState,
  'status' | 'settings' | 'policy' | 'sessions' | 'sessionId' | 'messages' | 'tools' | 'approvals' | 'questions' | 'draft' | 'attached' | 'busy'
>;

const blank = (): Blank => ({
  status: null,
  settings: null,
  policy: { disabled: [] },
  sessions: [],
  sessionId: null,
  messages: [],
  tools: [],
  approvals: [],
  questions: [],
  draft: '',
  attached: [],
  busy: false,
});

/** What a turn leaves behind when it is over, however it ended. */
const settled = () => ({ busy: false, tools: [], approvals: [], questions: [] });

export const useAgent = create<AgentState>()((set, get) => ({
  ...blank(),

  reset: () => set(blank()),

  init: async () => {
    // Nothing of what was on screen before belongs to what is opened now: not another
    // account's conversation, not another project's.
    get().reset();
    const [status, settings, policy, sessions] = await Promise.all([
      agentApi.status(),
      agentApi.settings(),
      agentApi.policy(),
      agentApi.sessions(),
    ]);
    set({ status, settings, policy, sessions });
    // Pick up where the user left off.
    if (sessions.length > 0) await get().openSession(sessions[0].id);
  },

  listen: async () => {
    const offs = await Promise.all([
      agentApi.onDelta(({ text }) => {
        const messages = get().messages;
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && last.streaming) {
          set({ messages: [...messages.slice(0, -1), { ...last, text: last.text + text }] });
        } else {
          // The assistant is writing again: after a tool, or after being steered.
          set({ messages: [...messages, { id: id(), role: 'assistant', text, streaming: true }] });
        }
      }),
      agentApi.onDone(() => {
        set({
          ...settled(),
          messages: get().messages.map((message) => (message.streaming ? { ...message, streaming: false } : message)),
        });
        void get().refreshSessions();
      }),
      agentApi.onAborted(() => {
        // What the turn was waiting for is gone; a card that is still on screen does nothing.
        set({
          ...settled(),
          messages: get().messages.map((message) => (message.streaming ? { ...message, streaming: false } : message)),
        });
      }),
      agentApi.onError(({ message, kind }) => {
        set({
          ...settled(),
          messages: [...get().messages, { id: id(), role: 'error', text: message, kind }],
        });
      }),
      agentApi.onApproval((approval) => set({ approvals: [...get().approvals, approval] })),
      agentApi.onQuestion((question) => set({ questions: [...get().questions, question] })),
      agentApi.onTool((tool) => {
        const tools = get().tools.filter((running) => running.callId !== tool.callId);
        if (tool.status === 'running') {
          set({ tools: [...tools, { callId: tool.callId, name: tool.name, status: tool.status }] });
        } else {
          set({ tools });
        }
      }),
      agentApi.onStatus((status) => {
        set({ status });
        if (status.state !== 'online') set({ busy: false, approvals: [], questions: [] });
      }),
      agentApi.onSession(({ id: sessionId, messages }) => {
        const { busy, messages: onScreen } = get();
        // While a message is on its way, the pane is ahead of the conversation the backend
        // has: the message being sent is not in it yet, and a conversation that has only
        // just been created has nothing in it at all. What the pane shows is kept then.
        const ahead =
          busy && messages.length <= onScreen.length && messages.every((m, i) => onScreen[i].role === m.role && onScreen[i].text === m.text);
        if (ahead) set({ sessionId: sessionId || null });
        else set({ sessionId: sessionId || null, messages: messages.map((message) => shown(message.role, message.text)) });
      }),
    ]);
    return () => offs.forEach((off) => off());
  },

  send: async (text) => {
    const state = get();
    const body = (text ?? state.draft).trim();
    if (!body || state.busy) return;
    set({
      messages: [...state.messages, { id: id(), role: 'user', text: body }],
      draft: '',
      attached: [],
      busy: true,
      tools: [],
      approvals: [],
      questions: [],
    });
    try {
      await agentApi.prompt(body, state.attached);
    } catch (error) {
      set({ busy: false, messages: [...get().messages, { id: id(), role: 'error', text: String(error), kind: 'unknown' }] });
    }
  },

  steer: async (text) => {
    const body = text.trim();
    if (!body || !get().busy) return;
    set({ draft: '', messages: [...get().messages, { id: id(), role: 'user', text: body, steered: true }] });
    try {
      await agentApi.steer(body);
    } catch (error) {
      set({ messages: [...get().messages, { id: id(), role: 'error', text: String(error), kind: 'unknown' }] });
    }
  },

  stop: async () => {
    // The backend drops what the turn was waiting for and says so. The pane is cleared
    // here as well, for when it could not be reached.
    await agentApi.abort().catch(() => undefined);
    set(settled());
  },

  approve: async (approved) => {
    // The one the user is looking at is the first one asked for.
    const [approval, ...rest] = get().approvals;
    if (!approval) return;
    set({ approvals: rest });
    // A card whose turn was stopped at that very moment is refused by the backend.
    await agentApi.approve(approval.callId, approved).catch(() => undefined);
  },

  answer: async (text) => {
    const [question, ...rest] = get().questions;
    if (!question) return;
    set({ questions: rest });
    if (text.trim()) {
      set({ messages: [...get().messages, { id: id(), role: 'user', text: text.trim(), steered: true }] });
    }
    await agentApi.answer(question.callId, text).catch(() => undefined);
  },

  setDraft: (draft) => set({ draft }),

  attach: (item) => {
    const attached = get().attached;
    if (attached.some((a) => a.id === item.id)) return;
    set({ attached: [...attached, item] });
  },

  detach: (id) => set({ attached: get().attached.filter((a) => a.id !== id) }),

  clearAttachments: () => set({ attached: [] }),

  refreshSessions: async () => {
    set({ sessions: await agentApi.sessions() });
  },

  newSession: async () => {
    // A turn that is still running belongs to the conversation that is being left.
    await get().stop();
    set({ messages: [], sessionId: null, ...settled() });
    await agentApi.newSession();
  },

  openSession: async (sessionId) => {
    await get().stop();
    set({ messages: [], ...settled() });
    await agentApi.openSession(sessionId);
  },

  deleteSession: async (sessionId) => {
    await agentApi.deleteSession(sessionId);
    await get().refreshSessions();
  },

  saveSettings: async (settings) => {
    set({ settings: await agentApi.saveSettings(settings) });
  },

  setKey: async (provider, key) => {
    await agentApi.setKey(provider, key);
  },

  hasKey: async () => {
    return agentApi.hasKey(get().settings?.provider ?? 'anthropic');
  },

  savePolicy: async (policy) => {
    set({ policy: await agentApi.savePolicy(policy) });
  },
}));
