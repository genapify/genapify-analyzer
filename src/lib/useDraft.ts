// Keeps the text being typed in a cell, and tells the backend about it shortly after typing stops.

import { useCallback, useEffect, useRef, useState } from 'react';

import { useApp } from '../store/app';
import { api } from './ipc';

export function useDraft(cellId: string, source: string, delay = 350) {
  const act = useApp((s) => s.act);
  const [draft, setDraft] = useState(source);
  const timer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const latest = useRef(source);

  // Take the backend's text whenever there is no local edit waiting to be sent.
  useEffect(() => {
    if (!dirty.current) {
      setDraft(source);
      latest.current = source;
    }
  }, [source]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (!dirty.current) return;
    dirty.current = false;
    void act(api.setSource(cellId, latest.current));
  }, [act, cellId]);

  const change = useCallback(
    (value: string) => {
      dirty.current = true;
      latest.current = value;
      setDraft(value);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, delay);
    },
    [flush, delay],
  );

  useEffect(() => () => flush(), [flush]);

  return { draft, change, flush };
}
