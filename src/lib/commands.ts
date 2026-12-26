// Everything the command palette can do. Built fresh each time the palette opens.

import * as actions from './actions';
import { ask, askNow, cellAttachment, tableAttachment } from './ask';
import { useDialog } from './dialog';
import { focusCell } from './cells';
import { joinPath, stripExtension } from '../components/ui';
import { useAgent } from '../store/agent';
import { useApp, type PaneId } from '../store/app';
import { KIND_LABEL, type Cell } from './types';

export interface Command {
  id: string;
  group: string;
  title: string;
  /** Words the user might type instead of the title. */
  keywords?: string;
  shortcut?: string;
  disabled?: boolean;
  run: () => void;
}

/** What a cell is called in a list: its result name, or its kind when it has none. */
export function cellTitle(cell: Cell): string {
  return cell.name || KIND_LABEL[cell.kind];
}

export function buildCommands(): Command[] {
  const s = useApp.getState();
  const nb = s.nb;
  const commands: Command[] = [];
  const add = (command: Command) => commands.push(command);

  const cells = nb?.cells ?? [];
  const activeIndex = s.activeCell ? cells.findIndex((c) => c.id === s.activeCell) : -1;
  const active = activeIndex >= 0 ? cells[activeIndex] : null;
  const number = activeIndex + 1;
  const running = !!nb?.running;

  add({ id: 'run-all', group: 'Run', title: 'Run all cells', keywords: 'execute', disabled: running || !cells.length, run: () => void actions.runAll() });
  add({ id: 'run-stale', group: 'Run', title: 'Run stale cells', keywords: 'execute changed', shortcut: '⇧⌘↵', disabled: running || !nb?.stale, run: () => void actions.runStale() });
  if (active && active.kind !== 'markdown') {
    add({ id: 'run-cell', group: 'Run', title: `Run cell ${number}`, keywords: 'execute', shortcut: '⌘↵', disabled: running, run: () => actions.runCell(active.id) });
  }
  add({ id: 'stop', group: 'Run', title: 'Stop the run', keywords: 'cancel interrupt', shortcut: '⌘.', disabled: !running, run: () => void actions.stop() });
  add({ id: 'restart-kernel', group: 'Run', title: 'Restart Python kernel', keywords: 'reset', disabled: running, run: () => void s.restartKernel() });

  add({ id: 'save', group: 'Notebook', title: 'Save notebook', shortcut: '⌘S', disabled: !nb?.dirty, run: () => void actions.save() });
  add({ id: 'new-notebook', group: 'Notebook', title: 'New notebook', keywords: 'create add', disabled: running, run: () => void actions.newNotebook() });
  add({ id: 'open-folder', group: 'Notebook', title: 'Open project folder…', keywords: 'project change', disabled: running, run: () => void actions.openFolder() });
  for (const path of s.recent) {
    if (path === s.project?.path) continue;
    add({ id: `open-project-${path}`, group: 'Notebook', title: `Open project ${path.split(/[\\/]/).pop()}`, keywords: 'recent folder switch', disabled: running, run: () => void actions.openProject(path) });
  }
  for (const file of s.project?.notebooks ?? []) {
    const path = joinPath(s.project!.path, file);
    add({ id: `open-${path}`, group: 'Notebook', title: `Open notebook ${stripExtension(file)}`, keywords: 'switch', disabled: running || path === nb?.path, run: () => void actions.openNotebook(path) });
  }
  for (const kind of ['sql', 'python', 'markdown', 'chart'] as const) {
    add({ id: `add-${kind}`, group: 'Notebook', title: `Add ${KIND_LABEL[kind]} cell`, keywords: 'new insert', run: () => void actions.addCell(kind, { after: s.activeCell ?? undefined }) });
  }
  add({ id: 'select-all', group: 'Notebook', title: 'Select all cells', keywords: 'pick bulk', disabled: !cells.length, run: () => s.setSelected(cells.map((c) => c.id)) });
  if (nb?.undo) add({ id: 'undo', group: 'Notebook', title: `Undo ${nb.undo.label}`, shortcut: '⌘Z', run: actions.undo });
  if (nb?.redo) add({ id: 'redo', group: 'Notebook', title: `Redo ${nb.redo.label}`, shortcut: '⇧⌘Z', run: actions.redo });

  if (active) {
    const title = cellTitle(active);
    add({ id: 'cell-duplicate', group: `Cell ${number}`, title: `Duplicate cell ${number}`, keywords: 'copy', run: () => void actions.duplicateCell(active.id) });
    add({ id: 'cell-up', group: `Cell ${number}`, title: `Move cell ${number} up`, shortcut: '⌥↑', disabled: activeIndex === 0, run: () => actions.moveCellBy(active.id, -1) });
    add({ id: 'cell-down', group: `Cell ${number}`, title: `Move cell ${number} down`, shortcut: '⌥↓', disabled: activeIndex === cells.length - 1, run: () => actions.moveCellBy(active.id, 1) });
    add({ id: 'cell-delete', group: `Cell ${number}`, title: `Delete cell ${number}`, keywords: 'remove', run: () => void actions.deleteCell(active.id) });
    if (active.kind === 'chart' && active.chart) {
      add({ id: 'cell-chart', group: `Cell ${number}`, title: `Edit chart in cell ${number}`, keywords: 'explorer builder', run: () => s.editChart(active.id, active.chart!) });
    }
    const table = (useApp.getState().outputs[active.id]?.outputs ?? []).find((o) => o.type === 'table');
    if (table && table.type === 'table') {
      add({ id: 'cell-pin', group: `Cell ${number}`, title: `Explore ${table.name}`, keywords: 'pin explorer open', run: () => s.pin(table.name) });
    }
    add({ id: 'cell-copy', group: `Cell ${number}`, title: `Copy source of cell ${number}`, run: () => void actions.copy(active.source, `Source of ${title}`) });
  }

  add({ id: 'find', group: 'Notebook', title: 'Find in the notebook', keywords: 'search text', shortcut: '⌘F', run: () => s.openFind() });

  add({ id: 'ask', group: 'Assistant', title: 'Ask the assistant…', keywords: 'question chat help', shortcut: '⌘4', run: () => s.focusPane('assistant') });
  if (active) {
    add({ id: 'explain', group: 'Assistant', title: `Explain cell ${number}`, keywords: 'ask what does', disabled: running, run: () => askNow(cellAttachment(active, activeIndex), 'Explain this cell.') });
  }
  const activePin = s.activePin;
  add({ id: 'ask-table', group: 'Assistant', title: activePin ? `Chart ${activePin}` : 'Chart a table…', keywords: 'ask plot graph visualise', disabled: running || !activePin, run: () => activePin && ask(tableAttachment(activePin), 'Make a chart of this table.') });
  add({ id: 'new-conversation', group: 'Assistant', title: 'New conversation', keywords: 'chat reset clear', run: () => void useAgent.getState().newSession() });
  add({ id: 'shortcuts', group: 'View', title: 'Show keyboard shortcuts', keywords: 'help keys', shortcut: '⌘/', run: () => useDialog.getState().showShortcuts() });

  add({ id: 'toggle-sources', group: 'View', title: 'Toggle Sources', keywords: 'sidebar left collapse expand hide show', shortcut: '⌘B', run: () => s.commandPanel('left', 'toggle') });
  add({ id: 'toggle-assistant', group: 'View', title: 'Toggle Assistant', keywords: 'sidebar right collapse expand hide show chat', shortcut: '⌥⌘B', run: () => s.commandPanel('right', 'toggle') });
  // From a page, going to a column leaves the page first.
  const goTo = (pane: PaneId) => () => {
    s.closePage();
    s.focusPane(pane);
  };
  add({ id: 'focus-notebook', group: 'View', title: 'Go to Notebook', shortcut: '⌘2', run: goTo('notebook') });
  add({ id: 'focus-explorer', group: 'View', title: 'Go to Explorer', shortcut: '⌘3', run: goTo('explorer') });
  add({ id: 'theme-light', group: 'View', title: 'Switch to light theme', keywords: 'appearance colour', disabled: s.prefs.theme === 'light', run: () => s.setPrefs({ theme: 'light' }) });
  add({ id: 'theme-dark', group: 'View', title: 'Switch to dark theme', keywords: 'appearance colour', disabled: s.prefs.theme === 'dark', run: () => s.setPrefs({ theme: 'dark' }) });
  add({ id: 'theme-system', group: 'View', title: 'Follow the system theme', keywords: 'appearance colour auto', disabled: s.prefs.theme === 'system', run: () => s.setPrefs({ theme: 'system' }) });

  add({ id: 'profile', group: 'Account', title: 'Open Profile', keywords: 'account user', run: () => s.openPage('profile') });
  add({ id: 'settings', group: 'Account', title: 'Open Settings', keywords: 'preferences options', shortcut: '⌘,', run: () => s.openPage('general') });
  add({ id: 'sign-out', group: 'Account', title: 'Sign out', keywords: 'log out leave', run: () => void actions.signOut() });
  if (s.page) add({ id: 'back', group: 'View', title: 'Back to the notebook', keywords: 'close settings profile', run: () => s.closePage() });

  cells.forEach((cell, i) => {
    add({ id: `go-${cell.id}`, group: 'Go to', title: `Cell ${i + 1}: ${cellTitle(cell)}`, keywords: 'jump', run: () => focusCell(cell.id) });
  });
  for (const item of s.catalog) {
    add({ id: `pin-${item.name}`, group: 'Go to', title: `Explore ${item.name}`, keywords: `pin table ${item.kind}`, run: () => s.pin(item.name) });
  }

  // A page covers the notebook, so what is under it is not what the commands would act on.
  return s.page ? commands.filter((command) => command.group === 'Account' || command.group === 'View') : commands;
}

/** Whether a command matches what was typed: every word has to appear somewhere in its text. */
export function matches(command: Command, query: string): boolean {
  const haystack = `${command.title} ${command.group} ${command.keywords ?? ''}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}
