import { useEffect, useState } from 'react';

import { dec, formatInt, typeLabel } from '../lib/format';
import { api } from '../lib/ipc';
import type { ColumnProfile } from '../lib/types';
import { useApp } from '../store/app';

/** One row per column: type, distinct count, null share, range, and a distribution. */
export function ProfileView({ name }: { name: string }) {
  const dataVersion = useApp((s) => s.dataVersion);
  const [profile, setProfile] = useState<ColumnProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setProfile(null);
    setError(null);
    api
      .tableProfile(name)
      .then((p) => live && setProfile(p))
      .catch((err) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [name, dataVersion]);

  if (error) return <p className="hint pad">{error}</p>;
  if (!profile) return <p className="hint pad">Profiling…</p>;

  return (
    <div className="prof">
      {profile.map((p) => {
        const max = Math.max(1, ...p.bins);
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
            <div className="pline">
              {p.bins.length > 0 ? (
                <div className="spark" aria-hidden="true">
                  {p.bins.map((b, i) => (
                    <i key={i} style={{ height: `${Math.max(4, Math.round((b / max) * 100))}%` }} />
                  ))}
                </div>
              ) : p.top.length > 0 ? (
                <span className="pstat top">
                  {p.top
                    .slice(0, 4)
                    .map(([value, n]) => `${value} (${formatInt(n)})`)
                    .join(', ')}
                </span>
              ) : null}
              <span className="prange num">{range(p)}</span>
            </div>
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
