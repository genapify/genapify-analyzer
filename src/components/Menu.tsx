// A list of actions that opens from a button.

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { formatKeys } from '../lib/shortcuts';
import { Popover } from './Popover';

export interface MenuItem {
  label: string;
  shortcut?: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** An icon before the label. */
  icon?: ReactNode;
  /** A line above this item. */
  separated?: boolean;
}

interface MenuProps {
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  align?: 'left' | 'right';
  /** Shown above the items, not as one of them. */
  header?: ReactNode;
  items: MenuItem[];
}

export function Menu({ label, trigger, triggerClassName, align, header, items }: MenuProps) {
  return (
    <Popover label={label} trigger={trigger} triggerClassName={triggerClassName} align={align}>
      {(close) => <MenuList header={header} items={items} close={close} />}
    </Popover>
  );
}

/** A menu that opens where the pointer was clicked, rather than from a button. */
export function ContextMenu({ at, items, onClose }: { at: { x: number; y: number } | null; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const panel = ref.current;
    if (!at || !panel) return;
    const margin = 8;
    setPosition({
      left: Math.max(margin, Math.min(at.x, window.innerWidth - panel.offsetWidth - margin)),
      top: Math.max(margin, Math.min(at.y, window.innerHeight - panel.offsetHeight - margin)),
    });
  }, [at]);

  useEffect(() => {
    if (!at) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [at, onClose]);

  if (!at) return null;
  return createPortal(
    <div ref={ref} role="dialog" aria-label="Table actions" className="popover" style={{ top: position?.top ?? -9999, left: position?.left ?? -9999 }}>
      <MenuList items={items} close={onClose} />
    </div>,
    document.body,
  );
}

function MenuList({ header, items, close }: { header?: ReactNode; items: MenuItem[]; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const enabled = (from: number, step: number) => {
    for (let i = from; i >= 0 && i < items.length; i += step) if (!items[i].disabled) return i;
    return -1;
  };
  const [active, setActive] = useState(() => Math.max(0, enabled(0, 1)));

  const focusItem = (index: number) => {
    setActive(index);
    ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')[index]?.focus();
  };

  useEffect(() => {
    focusItem(Math.max(0, enabled(0, 1)));
    // The list is mounted with the panel, so this runs once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (item: MenuItem) => {
    if (item.disabled) return;
    item.onSelect();
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const move = (step: number) => {
      e.preventDefault();
      let next = enabled(active + step, step);
      if (next < 0) next = step > 0 ? enabled(0, 1) : enabled(items.length - 1, -1);
      if (next >= 0) focusItem(next);
    };
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const edge = e.key === 'Home' ? enabled(0, 1) : enabled(items.length - 1, -1);
      if (edge >= 0) focusItem(edge);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      close();
    }
  };

  return (
    <div ref={ref} role="menu" className="menu" onKeyDown={onKeyDown}>
      {header}
      {items.map((item, i) => (
        <Fragment key={item.label}>
          {item.separated && <div className="menu-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={`menu-item ${item.danger ? 'danger' : ''}`}
            disabled={item.disabled}
            tabIndex={i === active ? 0 : -1}
            onMouseEnter={() => !item.disabled && setActive(i)}
            onClick={() => choose(item)}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.shortcut && <kbd>{formatKeys(item.shortcut)}</kbd>}
          </button>
        </Fragment>
      ))}
    </div>
  );
}
