import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

import { useApp, type ExplorerView } from '../store/app';
import { ChartBuilder } from './ChartBuilder';
import { ProfileView } from './ProfileView';
import { TableView } from './TableView';
import { ColumnHeader } from './ui';

const VIEWS: [ExplorerView, string][] = [
  ['table', 'Table'],
  ['chart', 'Chart'],
  ['profile', 'Profile'],
];

/** The workbench for one pinned result at a time: full table, chart builder, column profile. */
export function ExplorerPane() {
  const pinned = useApp((s) => s.pinned);
  const activePin = useApp((s) => s.activePin);
  const view = useApp((s) => s.view);
  const catalog = useApp((s) => s.catalog);
  const objects = useApp((s) => s.objects);
  const setView = useApp((s) => s.setView);
  const pin = useApp((s) => s.pin);
  const selectPin = useApp((s) => s.selectPin);
  const unpin = useApp((s) => s.unpin);
  const [missing, setMissing] = useState<string[]>([]);

  // A pinned table can be dropped by re-running a cell. It takes a moment to be sure:
  // the catalog is refetched after every run, and a new table is not in it until that lands.
  useEffect(() => {
    // A Python cell's result is one of the objects the app keeps to itself, and the catalog
    // does not show it, so the engine's own objects are asked as well.
    const absent = pinned.filter((name) => !catalog.some((item) => item.name === name) && !objects.includes(name));
    if (!absent.length) {
      setMissing([]);
      return;
    }
    const timer = window.setTimeout(() => setMissing(absent), 1500);
    return () => window.clearTimeout(timer);
  }, [pinned, catalog, objects]);

  const select = (index: number) => {
    const next = pinned[(index + pinned.length) % pinned.length];
    selectPin(next);
    document.getElementById(`exp-tab-${(index + pinned.length) % pinned.length}`)?.focus();
  };

  return (
    <div className="pane">
      <ColumnHeader title="Explorer">
        <div className="seg" role="group" aria-label="View">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" className={view === id ? 'on' : ''} aria-pressed={view === id} disabled={!activePin} onClick={() => setView(id)}>
              {label}
            </button>
          ))}
        </div>
      </ColumnHeader>

      {pinned.length > 0 && (
        <div className="exp-tabs" role="tablist" aria-label="Pinned results">
          {pinned.map((name, i) => (
            <div
              key={name}
              id={`exp-tab-${i}`}
              role="tab"
              tabIndex={name === activePin ? 0 : -1}
              aria-selected={name === activePin}
              aria-controls="exp-body"
              className={`tab ${name === activePin ? 'on' : ''} ${missing.includes(name) ? 'missing' : ''}`}
              title={missing.includes(name) ? `${name} no longer exists` : name}
              onClick={() => selectPin(name)}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                unpin(name);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  selectPin(name);
                } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  select(i + (e.key === 'ArrowRight' ? 1 : -1));
                }
              }}
            >
              {missing.includes(name) && <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />}
              <span>{name}</span>
              <button
                type="button"
                className="tabclose"
                aria-label={`Unpin ${name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  unpin(name);
                }}
              >
                <X size={11} strokeWidth={2} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="pane-body expbody" id="exp-body" role="tabpanel" aria-labelledby={activePin ? `exp-tab-${pinned.indexOf(activePin)}` : undefined}>
        {!activePin ? (
          <div className="empty">
            <p>Nothing pinned.</p>
            <p className="hint">Pin a result from a cell with Explore, or pick a table in Sources.</p>
            {catalog.length > 0 && (
              <div className="chips center">
                {catalog.slice(0, 6).map((item) => (
                  <button key={item.name} type="button" className="chip" onClick={() => pin(item.name)}>
                    {item.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : view === 'table' ? (
          <TableView name={activePin} />
        ) : view === 'chart' ? (
          <ChartBuilder name={activePin} />
        ) : (
          <ProfileView name={activePin} />
        )}
      </div>
    </div>
  );
}
