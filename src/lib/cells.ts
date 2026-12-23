// Finding and focusing cells in the notebook, by id or by position.

/** Runs `done` with the first of `selectors` that matches, which can take a few frames after a change. */
export function whenPresent(selectors: string | string[], done: (el: HTMLElement) => void, frames = 30): void {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  const find = () => {
    for (const selector of list) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) return el;
    }
    return null;
  };
  const tick = (left: number) => {
    const el = find();
    if (el) done(el);
    else if (left > 0) requestAnimationFrame(() => tick(left - 1));
  };
  tick(frames);
}

export const cellElement = (id: string): HTMLElement | null => document.getElementById(`cell-${id}`);

/** Puts the caret in a cell's editor, or on the cell itself when it has none. */
export function enterCell(el: HTMLElement): void {
  const editor = el.querySelector<HTMLElement>('.cm-content, .code.ghost');
  if (editor) editor.focus();
  else {
    const view = el.querySelector<HTMLElement>('.md-view');
    if (view) view.focus();
    else el.focus();
  }
}

/** Scrolls a cell into view and puts the caret in it. */
export function focusCell(id: string): void {
  whenPresent(`#cell-${id}`, (el) => {
    el.scrollIntoView({ block: 'nearest' });
    enterCell(el);
  });
}

/** Focuses the cell at `index`, if there is one: its editor, or the cell itself. */
export function focusCellAt(index: number, mode: 'edit' | 'cell' = 'edit', scroll = true): void {
  const el = document.querySelector<HTMLElement>(`.cell[data-index="${index}"]`);
  if (!el) return;
  if (scroll) el.scrollIntoView({ block: 'nearest' });
  if (mode === 'edit') enterCell(el);
  else el.focus();
}
