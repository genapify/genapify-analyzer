// Asking the assistant about the thing under the pointer.
//
// Every help button in the notebook does the same three things: it attaches
// a chip to the assistant's composer, it opens the composer, and it starts
// the question off. The chip points at something; the assistant fetches it
// from the backend when it wants it.

import { useAgent } from '../store/agent';
import { useApp } from '../store/app';
import type { AgentAttachment, Cell } from './types';

/** Points the assistant at something and opens the composer. */
export function ask(attachment: AgentAttachment, question?: string): void {
  useAgent.getState().attach(attachment);
  if (question !== undefined) useAgent.getState().setDraft(question);
  useApp.getState().focusPane('assistant');
}

/** Points the assistant at something and asks straight away. */
export function askNow(attachment: AgentAttachment, question: string): void {
  useAgent.getState().attach(attachment);
  useApp.getState().focusPane('assistant');
  void useAgent.getState().send(question);
}

/** The chip for the notebook as a whole. */
export function notebookAttachment(): AgentAttachment {
  return { id: 'notebook', kind: 'notebook', label: 'Notebook' };
}

/** The chip for a file in the project. */
export function fileAttachment(path: string, name: string): AgentAttachment {
  return { id: path, kind: 'file', label: name };
}

/** The chip for a cell. */
export function cellAttachment(cell: Cell, index: number): AgentAttachment {
  const failed = cell.state === 'error';
  return {
    id: cell.id,
    kind: 'cell',
    label: failed ? `Cell ${index + 1} error` : `Cell ${index + 1}`,
  };
}

/** The question to start from, given what the cell is doing. */
export function cellQuestion(cell: Cell): string {
  if (cell.state === 'error') return 'How do I fix this?';
  if (cell.kind === 'chart') return 'What does this chart show?';
  if (cell.kind === 'markdown') return 'Help me write this section.';
  if (cell.state === 'never') return 'What will this produce?';
  return 'What does this result show?';
}

/** The chip for a group of cells. */
export function cellsAttachment(ids: string[]): AgentAttachment {
  return {
    id: ids.join(','),
    kind: 'cells',
    label: `${ids.length} cells`,
  };
}

/** The chip for a table. */
export function tableAttachment(name: string): AgentAttachment {
  return { id: name, kind: 'table', label: name };
}
