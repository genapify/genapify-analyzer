import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

import { formatInt } from '../lib/format';
import { api } from '../lib/ipc';
import type { Filter, FilterOp, TableInfo } from '../lib/types';
import { useApp } from '../store/app';
import { DataGrid } from './DataGrid';

const OPS: [FilterOp, string][] = [
  ['contains', 'contains'],
  ['eq', '='],
  ['neq', '≠'],
  ['gt', '>'],
  ['gte', '≥'],
  ['lt', '<'],
  ['lte', '≤'],
  ['is_null', 'is null'],
  ['not_null', 'is not null'],
];

export function TableView({ name }: { name: string }) {
  const dataVersion = useApp((s) => s.dataVersion);
  const unpin = useApp((s) => s.unpin);
  const [info, setInfo] = useState<TableInfo | null>(null);
  const [filtered, setFiltered] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ column: string; desc: boolean } | null>(null);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [draft, setDraft] = useState<Filter>({ column: '', op: 'contains', value: '' });

  useEffect(() => {
    setSort(null);
    setFilters([]);
    setDraft({ column: '', op: 'contains', value: '' });
  }, [name]);

  useEffect(() => {
    let live = true;
    setInfo(null);
    setError(null);
    api
      .tableInfo(name)
      .then((i) => live && setInfo(i))
      .catch((err) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [name, dataVersion]);

  useEffect(() => {
    if (!filters.length) {
      setFiltered(null);
      return;
    }
    let live = true;
    api
      .tableCount({ name, offset: 0, limit: 0, filters })
      .then((n) => live && setFiltered(n))
      .catch(() => live && setFiltered(null));
    return () => {
      live = false;
    };
  }, [name, filters, dataVersion]);

  const toggleSort = (column: string) =>
    setSort((s) => (s?.column !== column ? { column, desc: false } : s.desc ? null : { column, desc: true }));

  const addFilter = () => {
    if (!draft.column) return;
    setFilters((all) => [...all, draft]);
    setDraft((d) => ({ ...d, value: '' }));
  };

  if (error) {
    return (
      <div className="empty">
        <p>This table is not available.</p>
        <p className="hint">{error}</p>
        <button className="btn" type="button" onClick={() => unpin(name)}>
          Unpin
        </button>
      </div>
    );
  }
  if (!info) return <p className="hint pad">Loading…</p>;

  const rows = filtered ?? info.rows;
  const needsValue = draft.op !== 'is_null' && draft.op !== 'not_null';

  return (
    <div className="tableview">
      <div className="filterbar">
        <select value={draft.column} aria-label="Filter column" onChange={(e) => setDraft({ ...draft, column: e.target.value })}>
          <option value="">Column…</option>
          {info.columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
        <select value={draft.op} aria-label="Filter operator" onChange={(e) => setDraft({ ...draft, op: e.target.value as FilterOp })}>
          {OPS.map(([op, label]) => (
            <option key={op} value={op}>
              {label}
            </option>
          ))}
        </select>
        {needsValue && (
          <input
            value={draft.value ?? ''}
            placeholder="Value"
            aria-label="Filter value"
            onChange={(e) => setDraft({ ...draft, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addFilter();
            }}
          />
        )}
        <button className="btn" type="button" onClick={addFilter} disabled={!draft.column}>
          Add filter
        </button>
        {filters.length > 0 && (
          <button className="link" type="button" onClick={() => setFilters([])}>
            Clear
          </button>
        )}
      </div>

      {filters.length > 0 && (
        <div className="chips">
          {filters.map((f, i) => (
            <span key={i} className="chip">
              {f.column} {OPS.find(([op]) => op === f.op)?.[1]} {needsValueOf(f) ? f.value : ''}
              <button type="button" aria-label="Remove filter" onClick={() => setFilters((all) => all.filter((_, j) => j !== i))}>
                <X size={11} strokeWidth={2} />
              </button>
            </span>
          ))}
        </div>
      )}

      <DataGrid name={name} rows={rows} columns={info.columns} sort={sort} filters={filters} onSort={toggleSort} />

      <div className="foot">
        <span className="num">
          {formatInt(rows)} rows × {info.columns.length} columns
        </span>
        {sort && (
          <span>
            , sorted by {sort.column} {sort.desc ? '↓' : '↑'}
          </span>
        )}
      </div>
    </div>
  );
}

const needsValueOf = (f: Filter) => f.op !== 'is_null' && f.op !== 'not_null';
