import { X } from 'lucide-react';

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
  const setView = useApp((s) => s.setView);
  const pin = useApp((s) => s.pin);
  const selectPin = useApp((s) => s.selectPin);
  const unpin = useApp((s) => s.unpin);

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
          {pinned.map((name) => (
            <div
              key={name}
              role="tab"
              tabIndex={0}
              aria-selected={name === activePin}
              className={`tab ${name === activePin ? 'on' : ''}`}
              onClick={() => selectPin(name)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  selectPin(name);
                }
              }}
            >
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

      <div className="pane-body expbody">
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
