// Typed wrappers over the assistant's commands and events.
// See src-tauri/src/agent.rs. These live here, apart from the app's other IPC,
// because the assistant is a thing of its own.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import type {
  AgentApproval,
  AgentAttachment,
  AgentPolicy,
  AgentQuestion,
  AgentSession,
  AgentSettings,
  AgentStatus,
  AgentToolCall,
  AgentToolInfo,
} from './types';

const call = <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);
const on = <T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn> =>
  listen<T>(event, (received) => cb(received.payload));

export const agentApi = {
  status: () => call<AgentStatus>('agent_status'),
  settings: () => call<AgentSettings>('agent_settings_get'),
  saveSettings: (settings: AgentSettings) => call<AgentSettings>('agent_settings_set', { settings }),
  setKey: (provider: string, key: string) => call<void>('agent_key_set', { provider, key }),
  deleteKey: (provider: string) => call<void>('agent_key_delete', { provider }),
  hasKey: (provider: string) => call<boolean>('agent_key_has', { provider }),

  tools: () => call<AgentToolInfo[]>('agent_tools'),
  policy: () => call<AgentPolicy>('agent_policy_get'),
  savePolicy: (policy: AgentPolicy) => call<AgentPolicy>('agent_policy_set', { policy }),

  prompt: (text: string, attachments: AgentAttachment[]) => call<string>('agent_prompt', { text, attachments }),
  steer: (text: string) => call<void>('agent_steer', { text }),
  abort: () => call<void>('agent_abort'),
  approve: (callId: string, approved: boolean) => call<void>('agent_approve', { callId, approved }),
  answer: (callId: string, text: string) => call<void>('agent_answer', { callId, text }),

  sessions: () => call<AgentSession[]>('agent_sessions'),
  openSession: (id: string) => call<void>('agent_session_open', { id }),
  newSession: () => call<void>('agent_session_new'),
  deleteSession: (id: string) => call<void>('agent_session_delete', { id }),

  /** The assistant's answer, a piece at a time. */
  onDelta: (cb: (payload: { requestId: string; text: string }) => void) => on('agent://delta', cb),
  /** The turn is over. */
  onDone: (cb: (payload: { requestId: string }) => void) => on('agent://done', cb),
  /** The turn was stopped: what it was waiting for is dropped. */
  onAborted: (cb: (payload: { requestId: string }) => void) => on('agent://aborted', cb),
  /** Something went wrong. */
  onError: (cb: (payload: { requestId: string; message: string; kind: string }) => void) => on('agent://error', cb),
  /** An operation is waiting for the user. */
  onApproval: (cb: (payload: AgentApproval) => void) => on('agent://approval', cb),
  /** The assistant asked something. */
  onQuestion: (cb: (payload: AgentQuestion) => void) => on('agent://question', cb),
  /** A tool started, finished or failed. */
  onTool: (cb: (payload: AgentToolCall & { requestId: string }) => void) => on('agent://tool', cb),
  /** The assistant's health changed. */
  onStatus: (cb: (payload: AgentStatus) => void) => on('agent://status', cb),
  /** The conversation changed: a new one, or one that was opened. */
  onSession: (cb: (payload: { id: string; messages: { role: string; text: string }[] }) => void) => on('agent://session', cb),
};
