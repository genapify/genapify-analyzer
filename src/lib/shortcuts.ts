// The keyboard map, for the cheat sheet. Keep it in step with `hotkeys.ts` and the editors' keymaps.

export interface ShortcutGroup {
  group: string;
  items: [string, string][];
}

export const SHORTCUTS: ShortcutGroup[] = [
  {
    group: 'Run',
    items: [
      ['Run the cell and what depends on it', '⌘↵'],
      ['Run and move to the next cell', '⇧↵'],
      ['Run stale cells', '⇧⌘↵'],
      ['Stop the run', '⌘.'],
    ],
  },
  {
    group: 'Notebook',
    items: [
      ['Save', '⌘S'],
      ['Undo', '⌘Z'],
      ['Redo', '⇧⌘Z'],
      ['Command palette', '⌘K'],
      ['Find in the notebook', '⌘F'],
      ['Next match', '⌘G'],
      ['Previous match', '⇧⌘G'],
      ['Keyboard shortcuts', '⌘/'],
    ],
  },
  {
    group: 'Cells',
    items: [
      ['Move the cell up or down', '⌥↑ ⌥↓'],
      ['Indent and unindent', 'Tab ⇧Tab'],
      ['Leave the editor; Tab then moves focus on', 'Esc'],
      ['Move between cells, when the cell itself has focus', '↑ ↓'],
      ['Edit the cell', '↵'],
      ['Select a range of cells', '⇧+click, ⇧↑ ⇧↓'],
      ['Add a cell to the selection, or remove it', '⌘+click'],
    ],
  },
  {
    group: 'Assistant',
    items: [
      ['Ask about the cell under the pointer', '⇧⌘A'],
      ['Ask the assistant, with nothing attached', '⌘4'],
    ],
  },
  {
    group: 'View',
    items: [
      ['Settings', '⌘,'],
      ['Sources', '⌘1'],
      ['Notebook', '⌘2'],
      ['Explorer', '⌘3'],
      ['Assistant', '⌘4'],
      ['Show or hide Sources', '⌘B'],
      ['Show or hide Assistant', '⌥⌘B'],
    ],
  },
];

/** A shortcut as it should be written on this platform. */
export function formatKeys(keys: string): string {
  if (navigator.userAgent.includes('Macintosh')) return keys;
  return keys.replace(/⌘/g, 'Ctrl+').replace(/⌥/g, 'Alt+').replace(/⇧/g, 'Shift+').replace(/↵/g, 'Enter');
}
