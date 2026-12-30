// The assistant's backend, faked, for tests of the store and the pane.
//
// The real module talks to the app's Rust side. This one answers the same
// calls and lets a test deliver the events the Rust side would send.

import { vi } from 'vitest';

import type { AgentPolicy, AgentSettings, AgentStatus } from '../lib/types';

/** The callbacks the store subscribed with, by event. */
export const listeners = new Map<string, (payload: unknown) => void>();

/** Delivers an event, as the backend would. */
export function emit(event: string, payload: unknown): void {
  const listener = listeners.get(event);
  if (!listener) throw new Error(`nothing is listening for ${event}`);
  listener(payload);
}

export function resetListeners(): void {
  listeners.clear();
}

export function makeAgentApi() {
  const on = (event: string) =>
    vi.fn(async (cb: (payload: unknown) => void) => {
      listeners.set(event, cb);
      return () => undefined;
    });
  return {
    status: vi.fn(async (): Promise<AgentStatus> => ({ state: 'stopped', error: null, node: null, models: [], busy: false, env: [] })),
    settings: vi.fn(
      async (): Promise<AgentSettings> => ({ provider: 'anthropic', model: 'claude-sonnet-5-6', thinking_level: 'medium', permission: 'ask-all' }),
    ),
    setKey: vi.fn(async () => undefined),
    deleteKey: vi.fn(async () => undefined),
    hasKey: vi.fn(async () => true),
    tools: vi.fn(async () => []),
    policy: vi.fn(async (): Promise<AgentPolicy> => ({ disabled: [] })),
    savePolicy: vi.fn(async (policy: AgentPolicy) => policy),
    saveSettings: vi.fn(async (settings: AgentSettings) => settings),
    prompt: vi.fn(async () => 'r1'),
    steer: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    approve: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    sessions: vi.fn(async () => []),
    openSession: vi.fn(async () => undefined),
    newSession: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    onDelta: on('delta'),
    onDone: on('done'),
    onAborted: on('aborted'),
    onError: on('error'),
    onApproval: on('approval'),
    onQuestion: on('question'),
    onTool: on('tool'),
    onStatus: on('status'),
    onSession: on('session'),
  };
}
