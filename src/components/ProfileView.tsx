import { useEffect, useState } from 'react';

import { dec, formatInt, typeLabel } from '../lib/format';
import { api } from '../lib/ipc';
import type { ColumnProfile } from '../lib/types';
import { useApp } from '../store/app';
import { Loading } from './ui';

/** One row per column: type, distinct count, null share, range, and a distribution. */
export function ProfileView({ name }: { name: string }) {
  const dataVersion = useApp((s) => s.dataVersion);
  const [profile, setProfile] = useState<{ name: string; rows: ColumnProfile[] } | null>(null);
  const [failure, setFailure] = useState<{ name: string; text: string } | null>(null);

  // The profile is replaced in place after a run, so the page does not blink while it is worked out again.
  useEffect(() => {
    let live = true;
    api
      .tableProfile(name)
      .then((rows) => {
        if (!live) return;
        setProfile({ name, rows });
        setFailure(null);
      })
      .catch((err) => live && setFailure({ name, text: String(err) }));
    return () => {
      live = false;
    };
  }, [name, dataVersion]);

  const failed = failure?.name === name ? failure.text : null;
  if (failed) return <p className="hint pad error-text">{failed}</p>;
  const rows = profile?.name === name ? profile.rows : null;
  if (!rows) return <Loading label="Profiling columns" />;

  // The commonest values of a text column lead to the rows that have them.
  const filterBy = (column: string, value: string) => {
    const s = useApp.getState();
    s.setFilters(name, [...(s.tables[name]?.filters ?? []), { column, op: 'eq', value }]);
    s.setView('table');
  };

  return (
    <div className="prof">
      {rows.map((p) => {
        const max = Math.max(1, ...p.bins);
        const topMax = Math.max(1, ...p.top.map(([, n]) => n));
        return (
          <div className="prow" key={p.name}>
            <div className="pline">
              <span className="mono pname">{p.name}</span>
              <span className="ptype">{typeLabel(p.data_type)}</span>
              <span className="sp" />
              <span className="pstat num">
                {formatInt(p.distinct)} distinct, {p.nulls}% nulls
              </span>
            </div>
            {p.bins.length > 0 ? (
              <div className="pline">
                <div className="spark" aria-hidden="true">
                  {p.bins.map((b, i) => (
                    <i key={i} style={{ height: `${Math.max(4, Math.round((b / max) * 100))}%` }} />
                  ))}
                </div>
                <span className="prange num">{range(p)}</span>
              </div>
            ) : p.top.length > 0 ? (
              <ul className="topvals">
                {p.top.slice(0, 5).map(([value, n]) => (
                  <li key={value}>
                    <button type="button" className="topval" title={`Show the rows where ${p.name} is ${value}`} onClick={() => filterBy(p.name, value)}>
                      <span className="topval-name">{value}</span>
                      <span className="topval-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(2, (n / topMax) * 100)}%` }} />
                      </span>
                      <span className="topval-count num">{formatInt(n)}</span>
                    </button>
                  </li>
                ))}
                <li className="prange num">{range(p)}</li>
              </ul>
            ) : (
              <div className="pline">
                <span className="prange num">{range(p)}</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A number as DuckDB printed it, in the app's own formatting when it is one. */
function tidy(value: string | null): string {
  if (value === null || value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) ? dec.format(n) : value;
}

function range(p: ColumnProfile): string {
  const parts: string[] = [];
  if (p.min !== null && p.max !== null) parts.push(`${tidy(p.min)} to ${tidy(p.max)}`);
  if (p.avg !== null && p.avg !== '') parts.push(`mean ${tidy(p.avg)}`);
  return parts.join(', ');
}
