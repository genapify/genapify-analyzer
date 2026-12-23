// Dragging a cell to a new place in the notebook, with the pointer.

import { useCallback, useRef, useState } from 'react';

import { useApp } from '../store/app';
import { api } from './ipc';

/** Where the dragged cell would land: its index in the list without itself, and the y of the gap. */
export interface Drop {
  index: number;
  top: number;
}

export function useCellDrag() {
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  const start = useCallback((cellId: string, event: React.PointerEvent) => {
    if (event.button !== 0 || cleanup.current) return;
    const body = document.getElementById('nb-body');
    const from = useApp.getState().nb?.cells.findIndex((c) => c.id === cellId) ?? -1;
    if (!body || from < 0) return;
    event.preventDefault();
    // With the pointer captured, moves and the release keep arriving even over other windows.
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // A pointer that is not tracked by the browser, such as a scripted one, cannot be captured.
    }

    let latest: Drop | null = null;
    let lastY = event.clientY;

    const measure = (y: number): Drop => {
      const cells = Array.from(body.querySelectorAll<HTMLElement>('.cell'));
      const top = body.getBoundingClientRect().top;
      let index = cells.length;
      let line = cells.length ? cells[cells.length - 1].getBoundingClientRect().bottom : top;
      for (let i = 0; i < cells.length; i++) {
        const box = cells[i].getBoundingClientRect();
        if (y < box.top + box.height / 2) {
          index = i;
          line = box.top;
          break;
        }
      }
      // `index` counts every cell above the gap; the dragged cell is not among them once it moves.
      return { index: from < index ? index - 1 : index, top: line - top + body.scrollTop };
    };

    const show = () => {
      const next = measure(lastY);
      if (latest && latest.index === next.index && Math.abs(latest.top - next.top) < 0.5) return;
      latest = next;
      setDrop(next);
    };

    // Near the top or bottom edge the notebook scrolls, faster the closer the pointer is to the
    // edge, and the gap under the pointer moves with it. The speed is in pixels per second, so it
    // does not depend on the display's frame rate.
    const EDGE = 48;
    const SPEED = 700;
    let lastTime = performance.now();
    const tick = (now: number) => {
      const seconds = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;
      const box = body.getBoundingClientRect();
      const above = box.top + EDGE - lastY;
      const below = lastY - (box.bottom - EDGE);
      const depth = Math.max(above, below);
      if (depth > 0) body.scrollTop += (above > below ? -1 : 1) * Math.min(1, depth / EDGE) * SPEED * seconds;
      show();
      frame = requestAnimationFrame(tick);
    };

    const finish = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      cleanup.current = null;
      setDragging(null);
      setDrop(null);
    };
    const onMove = (e: PointerEvent) => {
      lastY = e.clientY;
      show();
    };
    const onUp = () => {
      const target = latest?.index ?? from;
      finish();
      if (target !== from) void useApp.getState().act(api.moveCell(cellId, target));
    };
    const onCancel = () => finish();

    let frame = requestAnimationFrame(tick);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    cleanup.current = finish;
    setDragging(cellId);
    show();
  }, []);

  return { dragging, drop, start };
}
