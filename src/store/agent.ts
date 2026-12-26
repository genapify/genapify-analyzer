// The assistant's state: the conversation, the tools it is running, and the
// writes that are waiting for the user.

import { create } from 'zustand';

import { api } from '../lib/ipc';
import type { AgentApproval, AgentAttachment, AgentMessage, AgentSettings, AgentStatus, AgentToolCall } from '../lib/types';

interface AgentState {
  status: AgentStatus | null;
  settings: AgentSettings | null;
  messages: AgentMessage[];
  /** The tools running now, newest last. */
  tools: AgentToolCall[];
  /** The write waiting for the user, if there is one. */
  approval: AgentApproval | null;
  /** What the user has typed but not sent. */
  draft: string;
  /** What the user pointed at: cells, a table, the notebook. */
  attached: AgentAttachment[];
  /** Whether a turn is in flight. */
  busy: boolean;

  init: () => Promise<void>;
  listen: () => Promise<() => void>;
  send: (text?: string) => Promise<void>;
  stop: () => Promise<void>;
  steer: (text: string) => Promise<void>;
  approve: (approved: boolean) => Promise<void>;
  setDraft: (text: string) => void;
  attach: (item: AgentAttachment) => void;
  detach: (id: string) => void;
  clearAttachments: () => void;
  reset: () => Promise<void>;
  saveSettings: (settings: AgentSettings) => Promise<void>;
  setKey: (provider: string, key: string) => Promise<void>;
  hasKey: () => Promise<boolean>;
}

let nextId = 0;
const id = () => `m${++nextId}`;

export const useAgent = create<AgentState>()((set, get) => ({
  status: null,
  settings: null,
  messages: [],
  tools: [],
  approval: null,
  draft: '',
  attached: [],
  busy: false,

  init: async () => {
    const [status, settings] = await Promise.all([api.agentStatus(), api.agentSettings()]);
    set({ status, settings });
  },

  listen: async () => {
    const offs = await Promise.all([
      api.onAgentDelta(({ requestId, text }) => {
        const messages = get().messages;
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && last.id === requestId) {
          set({ messages: [...messages.slice(0, -1), { ...last, text: last.text + text }] });
        } else {
          set({ messages: [...messages, { id: requestId, role: 'assistant', text }] });
        }
      }),
      api.onAgentDone(({ requestId }) => {
        set({ busy: false, tools: [] });
        const messages = get().messages;
        const last = messages[messages.length - 1];
        // A turn that ended with nothing said still deserves a place in the
        // conversation, so the user can see that it happened.
        if (!last || last.id !== requestId) {
          set({ messages: [...messages, { id: requestId, role: 'assistant', text: '' }] });
        }
      }),
      api.onAgentError(({ requestId, message }) => {
        set({ busy: false, tools: [], messages: [...get().messages, { id: `${requestId}-e`, role: 'error', text: message }] });
      }),
      api.onAgentApproval((approval) => {
        set({ approval });
      }),
      api.onAgentTool((tool) => {
        const tools = get().tools.filter((t) => t.callId !== tool.callId);
        if (tool.status === 'running') {
          set({ tools: [...tools, { callId: tool.callId, name: tool.name, status: tool.status }] });
        } else {
          set({ tools });
        }
      }),
      api.onAgentStatus((status) => {
        set({ status });
      }),
    ]);
    return () => offs.forEach((off) => off());
  },

  send: async (text) => {
    const state = get();
    const body = (text ?? state.draft).trim();
    if (!body || state.busy) return;
    const user: AgentMessage = { id: id(), role: 'user', text: body };
    set({
      messages: [...state.messages, user],
      draft: '',
      attached: [],
      busy: true,
      tools: [],
      approval: null,
    });
    try {
      await api.agentPrompt(body, state.attached);
    } catch (error) {
      set({ busy: false, messages: [...get().messages, { id: id(), role: 'error', text: String(error) }] });
    }
  },

  stop: async () => {
    await api.agentAbort();
    set({ busy: false });
  },

  steer: async (text) => {
    await api.agentSteer(text);
    set({ draft: '' });
  },

  approve: async (approved) => {
    const approval = get().approval;
    if (!approval) return;
    set({ approval: null });
    await api.agentApprove(approval.callId, approved);
  },

  setDraft: (draft) => set({ draft }),

  attach: (item) => {
    const attached = get().attached;
    if (attached.some((a) => a.id === item.id)) return;
    set({ attached: [...attached, item] });
  },

  detach: (id) => set({ attached: get().attached.filter((a) => a.id !== id) }),

  clearAttachments: () => set({ attached: [] }),

  reset: async () => {
    await api.agentReset();
    set({ messages: [], tools: [], approval: null, busy: false });
  },

  saveSettings: async (settings) => {
    const saved = await api.setAgentSettings(settings);
    set({ settings: saved });
  },

  setKey: async (provider, key) => {
    await api.setAgentKey(provider, key);
  },

  hasKey: async () => {
    const provider = get().settings?.provider ?? 'anthropic';
    return api.agentKeyHas(provider);
  },
}));
