// App-wide shortcuts. One capture-phase listener, so they work wherever focus is.

import { useEffect } from 'react';

import * as actions from './actions';
import { ask, cellAttachment, cellQuestion } from './ask';
import { useDialog } from './dialog';
import { hasUnsentText } from './useDraft';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';

const mod = (e: KeyboardEvent) => e.metaKey || e.ctrlKey;
const PANES = ['sources', 'notebook', 'explorer', 'assistant'] as const;

function inTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('.cm-editor, textarea, input');
}

/** The cell the event happened in, if it happened in one. */
function cellOf(target: EventTarget | null): string | null {
  const el = target instanceof HTMLElement ? target.closest('.cell') : null;
  return el?.id.startsWith('cell-') ? el.id.slice('cell-'.length) : null;
}

export function useHotkeys(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const s = useApp.getState();
      const dialogs = useDialog.getState();
      // Nothing here applies until someone is signed in.
      if (!useAuth.getState().session || s.paletteOpen || dialogs.question || dialogs.namePrompt || dialogs.sheet) return;

      if (mod(e)) {
        const key = e.key.toLowerCase();
        if (key === ',' && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          if (s.page) s.closePage();
          else s.openPage('general');
          return;
        }
        // A page covers the notebook, and keeps only the shortcuts that belong to the app as a whole.
        if (s.page && key !== 'k' && key !== '/') return;
        let run: (() => void) | undefined;
        if (key === 's' && !e.shiftKey) {
          run = () => void actions.save();
        } else if (key === 'k' && !e.shiftKey) {
          run = () => s.setPaletteOpen(true);
        } else if (key === 'b') {
          run = e.altKey ? () => s.commandPanel('right', 'toggle') : () => s.commandPanel('left', 'toggle');
        } else if (key === 'f' && !e.shiftKey) {
          run = () => s.openFind();
        } else if (key === 'g' && s.find.open) {
          run = () => s.stepFind(e.shiftKey ? -1 : 1);
        } else if (key === 'a' && e.shiftKey) {
          // The cell the pointer is over, or the one being worked in.
          const cells = s.nb?.cells ?? [];
          const under = cellOf(e.target) ?? s.activeCell;
          const index = cells.findIndex((c) => c.id === under);
          if (index >= 0) run = () => ask(cellAttachment(cells[index], index), cellQuestion(cells[index]));
        } else if (key === '/') {
          run = () => dialogs.showShortcuts();
        } else if (key === '.') {
          run = () => void actions.stop();
        } else if (e.key === 'Enter' && e.shiftKey) {
          run = () => void actions.runStale();
        } else if (e.key === 'Enter' && !e.altKey && s.activeCell && !inTextField(e.target)) {
          // Inside an editor the editor's own keymap runs the cell; elsewhere this does.
          run = () => actions.runCell(s.activeCell!);
        } else if (key === 'z' || (key === 'y' && e.ctrlKey)) {
          const forward = e.shiftKey || key === 'y';
          const entry = forward ? s.nb?.redo : s.nb?.undo;
          // An editor undoes its own typing; anything else goes through the notebook's history.
          // Typing that is still on its way to the backend counts as well: the notebook does
          // not know about it yet, and its history would undo the last change of its own.
          const editing = inTextField(e.target);
          if (editing && (entry?.text || hasUnsentText(cellOf(e.target)))) return;
          if (!entry) return;
          run = forward ? actions.redo : actions.undo;
        } else if (!e.shiftKey && !e.altKey && ['1', '2', '3', '4'].includes(e.key)) {
          run = () => s.focusPane(PANES[Number(e.key) - 1]);
        }
        if (run) {
          e.preventDefault();
          e.stopPropagation();
          run();
        }
        return;
      }

      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && s.activeCell) {
        e.preventDefault();
        e.stopPropagation();
        void actions.nudgeCell(s.activeCell, e.key === 'ArrowUp' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
}
