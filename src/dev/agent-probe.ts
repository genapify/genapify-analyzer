// Dev only: the walk through the assistant's newer parts — pointing with @,
// steering, answering a question, and the list of conversations.
//
// It is called from the probe's walk (src/dev/probe.ts) with the probe's own
// helpers, and needs the assistant started on a scripted provider, for example:
//
//   ANALYZER_AGENT_FAUX='[{"tool":{"name":"ask_user","arguments":{"question":"Which region?","options":["North","West"]}}},{"text":"North it is."}]'

import { useAgent } from '../store/agent';
import { useApp } from '../store/app';

export interface ProbeKit {
  step: (name: string, run: () => Promise<void>) => Promise<void>;
  send: (label: string, data: unknown) => Promise<unknown>;
  until: <T>(what: string, check: () => T | null | undefined | false, timeout?: number) => Promise<T>;
  sleep: (ms: number) => Promise<unknown>;
  byText: (selector: string, label: string) => HTMLElement | null;
  text: (el: Element | null | undefined) => string;
  setValue: (field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => void;
}

const key = (target: Element, name: string) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

export async function assistantSteps(k: ProbeKit): Promise<void> {
  const pane = () => document.querySelector<HTMLElement>('#panel-assistant');
  const composer = () => {
    const field = pane()?.querySelector<HTMLTextAreaElement>('textarea');
    if (!field) throw new Error('the assistant has no composer');
    return field;
  };

  await k.step('agent-mentions', async () => {
    // "@" lists what can be pointed at; Enter takes the first.
    k.setValue(composer(), 'what is in @');
    await k.sleep(150);
    const options = Array.from(pane()?.querySelectorAll('.mention') ?? []).map(k.text);
    key(composer(), 'Enter');
    await k.sleep(150);
    await k.send('agent-mentions', {
      options,
      chip: k.text(pane()?.querySelector('.chips.attached .chip') ?? null),
      draft: composer().value,
      notebook: useApp.getState().nb?.name ?? null,
    });
    // Leave nothing behind for the next step.
    useAgent.getState().clearAttachments();
    useAgent.getState().setDraft('');
  });

  await k.step('agent-question', async () => {
    // The assistant asks something, and waits. Nothing else happens until the user answers.
    k.setValue(composer(), 'chart one region');
    await k.sleep(100);
    pane()?.querySelector<HTMLElement>('.composer .btn.primary')?.click();
    const asked = await k.until('the question', () => pane()?.querySelector('.question'), 20000);
    await k.send('agent-question', {
      question: k.text(asked.querySelector('.question-text')),
      options: Array.from(asked.querySelectorAll('.question-options .btn')).map(k.text),
    });
    const first = asked.querySelector<HTMLElement>('.question-options .btn');
    if (first) first.click();
    else {
      const field = asked.querySelector<HTMLInputElement>('.question-input input');
      if (field) k.setValue(field, 'North');
      asked.querySelector<HTMLElement>('.question-input .btn.primary')?.click();
    }
    await k.until('the answer', () => {
      const last = useAgent.getState().messages.at(-1);
      return last && last.role === 'assistant' && last.text ? last : null;
    }, 20000);
    await k.sleep(300);
    await k.send('agent-answered', { messages: useAgent.getState().messages.map((m) => `${m.role}: ${m.text}`) });
  });

  await k.step('agent-steer', async () => {
    // While the assistant works, a message changes its course.
    k.setValue(composer(), 'count the rows');
    await k.sleep(100);
    pane()?.querySelector<HTMLElement>('.composer .btn.primary')?.click();
    await k.until('the assistant to start', () => useAgent.getState().busy, 20000);

    k.setValue(composer(), 'by region instead');
    await k.sleep(100);
    key(composer(), 'Enter');
    await k.sleep(200);
    await k.send('agent-steer', {
      button: k.text(pane()?.querySelector('.composer .btn.primary') ?? null),
      messages: useAgent.getState().messages.map((m) => ({ role: m.role, steered: !!m.steered, text: m.text })),
    });
    await k.until('the turn to end', () => !useAgent.getState().busy, 30000);
  });

  await k.step('agent-sessions', async () => {
    // What was said is kept with the project, and a new conversation starts empty.
    const before = useAgent.getState().sessions.length;
    pane()?.querySelector<HTMLElement>('button[aria-label="Conversations"]')?.click();
    await k.sleep(200);
    const list = document.querySelector('.sessions');
    const titles = Array.from(list?.querySelectorAll('.session-title') ?? []).map(k.text);
    await k.send('agent-sessions', { before, titles, current: useAgent.getState().sessionId });

    list?.querySelector<HTMLElement>('.session-new')?.click();
    await k.sleep(200);
    await k.send('agent-new-conversation', { messages: useAgent.getState().messages.length, sessionId: useAgent.getState().sessionId });
  });
}
