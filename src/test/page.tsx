// Draws a component in a container of its own, and works it the way a person would.

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach } from 'vitest';

// React needs to be told that it is being driven by a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no media queries to report, so the theme follows the light one unless a test says otherwise.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

// jsdom does not scroll elements, so a page that scrolls itself to the top finds nothing to call.
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => undefined;

const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function must<T>(found: T | null, what: string): T {
  if (found === null) throw new Error(`nothing matches ${what}`);
  return found;
}

interface Scope {
  find: <T extends HTMLElement = HTMLElement>(selector: string) => T;
  all: (selector: string) => HTMLElement[];
  texts: (selector: string) => string[];
  byText: (selector: string, label: string) => HTMLElement;
}

function scope(root: ParentNode): Scope {
  return {
    find: <T extends HTMLElement = HTMLElement>(selector: string) => must(root.querySelector<T>(selector), selector),
    all: (selector) => Array.from(root.querySelectorAll<HTMLElement>(selector)),
    texts: (selector) => Array.from(root.querySelectorAll(selector)).map(text),
    byText: (selector, label) => must(Array.from(root.querySelectorAll<HTMLElement>(selector)).find((el) => text(el) === label) ?? null, `${selector} with the text “${label}”`),
  };
}

export interface Page extends Scope {
  container: HTMLElement;
  /** The same lookups across the whole document, for what is drawn in a portal: menus, toasts, dialogs. */
  screen: Scope;
  click: (selector: string) => Promise<void>;
  /** Clicks a button or a link in the component by its text. */
  press: (label: string) => Promise<void>;
  /** The same two, for what is drawn in a portal: a menu, a toast, a dialog. */
  screenClick: (selector: string) => Promise<void>;
  screenPress: (label: string) => Promise<void>;
  /** Presses a key, as the window hears it. */
  key: (key: string, init?: KeyboardEventInit) => Promise<void>;
  /** Does something to the page and lets React finish what it set off. */
  run: (done: () => void) => Promise<void>;
  /** Types into an input or a textarea, so that React sees the change. */
  type: (selector: string, value: string) => Promise<void>;
  draw: (element: ReactNode) => Promise<void>;
}

const open: { root: Root; container: HTMLElement }[] = [];

/** Every page a test opened is closed after it, so that one test's DOM is not in the next one's way. */
afterEach(() => {
  for (const page of open.splice(0)) {
    act(() => page.root.unmount());
    page.container.remove();
  }
});

export function mount(): Page {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  open.push({ root, container });
  const own = scope(container);
  const screen = scope(document.body);

  const work = async (done: () => void) => {
    await act(async () => {
      done();
    });
  };

  return {
    ...own,
    container,
    screen,
    click: (selector) => work(() => own.find(selector).click()),
    press: (label) => work(() => own.byText('button, a', label).click()),
    screenClick: (selector) => work(() => screen.find(selector).click()),
    screenPress: (label) => work(() => screen.byText('button, a', label).click()),
    key: (key, init) => work(() => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))),
    run: work,
    type: (selector, value) =>
      work(() => {
        const field = own.find<HTMLInputElement | HTMLTextAreaElement>(selector);
        const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }),
    draw: (element) => act(async () => root.render(element)),
  };
}
