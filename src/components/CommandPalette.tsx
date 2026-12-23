// Cmd+K: every action in the app, found by typing.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { buildCommands, matches, type Command } from '../lib/commands';
import { formatKeys } from '../lib/shortcuts';
import { useApp } from '../store/app';

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const [commands, setCommands] = useState<Command[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCommands(buildCommands());
    setQuery('');
    setSelected(0);
    inputRef.current?.focus();
    return () => previous?.focus();
  }, [open]);

  const shown = useMemo(() => commands.filter((command) => matches(command, query)), [commands, query]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, shown]);

  if (!open) return null;

  const run = (command: Command | undefined) => {
    if (!command || command.disabled) return;
    setOpen(false);
    command.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected((i) => Math.min(shown.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(shown[selected]);
    }
  };

  const current = shown[selected];

  return createPortal(
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Commands" onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          className="palette-input"
          role="combobox"
          aria-expanded
          aria-controls="palette-list"
          aria-activedescendant={current ? `palette-${current.id}` : undefined}
          aria-label="Search commands"
          placeholder="Type a command"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div ref={listRef} id="palette-list" role="listbox" aria-label="Commands" className="palette-list">
          {shown.length === 0 && <p className="hint pad">No command matches “{query}”.</p>}
          {shown.map((command, i) => (
            <Fragment key={command.id}>
              {(i === 0 || shown[i - 1].group !== command.group) && <div className="palette-group">{command.group}</div>}
              <button
                type="button"
                id={`palette-${command.id}`}
                role="option"
                aria-selected={i === selected}
                aria-disabled={command.disabled || undefined}
                className={`palette-item ${command.disabled ? 'disabled' : ''}`}
                tabIndex={-1}
                onMouseMove={() => setSelected(i)}
                onClick={() => run(command)}
              >
                <span>{command.title}</span>
                {command.shortcut && <kbd>{formatKeys(command.shortcut)}</kbd>}
              </button>
            </Fragment>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
