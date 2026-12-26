import { useEffect, useState } from 'react';
import { Copy, ListFilter, X } from 'lucide-react';

import * as actions from '../lib/actions';
import { queryToSql } from '../lib/export';
import { formatInt } from '../lib/format';
import { ask, tableAttachment } from '../lib/ask';
import { api } from '../lib/ipc';
import type { Filter, FilterOp, TableInfo } from '../lib/types';
import { useApp, type TableState } from '../store/app';
import { DataGrid } from './DataGrid';
import { ContextMenu, Menu, type MenuItem } from './Menu';
import { Popover } from './Popover';
import { Loading } from './ui';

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

const EMPTY: TableState = { sort: null, filters: [] };

const needsValueOf = (f: Filter) => f.op !== 'is_null' && f.op !== 'not_null';
const describe = (f: Filter) => `${f.column} ${OPS.find(([op]) => op === f.op)?.[1] ?? f.op}${needsValueOf(f) ? ` ${f.value ?? ''}` : ''}`;

export function TableView({ name }: { name: string }) {
  const dataVersion = useApp((s) => s.dataVersion);
  const unpin = useApp((s) => s.unpin);
  const { sort, filters } = useApp((s) => s.tables[name]) ?? EMPTY;
  const setSort = useApp((s) => s.setSort);
  const setFilters = useApp((s) => s.setFilters);
  const toggleSort = useApp((s) => s.toggleSort);
  const [info, setInfo] = useState<TableInfo | null>(null);
  const [failure, setFailure] = useState<{ name: string; text: string } | null>(null);
  const [filtered, setFiltered] = useState<number | null>(null);
  const [draft, setDraft] = useState<Filter>({ column: '', op: 'contains', value: '' });
  const [filterOpen, setFilterOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; column: string; row?: number; text?: string | null } | null>(null);

  useEffect(() => {
    setDraft({ column: '', op: 'contains', value: '' });
    setFilterOpen(false);
    setMenu(null);
  }, [name]);

  // The table's shape is refetched after every run, and replaced in place so that
  // the grid keeps its scroll, selection and column widths.
  useEffect(() => {
    let live = true;
    api
      .tableInfo(name)
      .then((i) => {
        if (!live) return;
        setInfo(i);
        setFailure(null);
      })
      .catch((err) => live && setFailure({ name, text: String(err) }));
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

  const addFilter = () => {
    if (!draft.column) return;
    setFilters(name, [...filters, draft]);
    setDraft((d) => ({ ...d, value: '' }));
  };

  const removeFilter = (index: number) => setFilters(name, filters.filter((_, i) => i !== index));

  const columnItems = (column: string): MenuItem[] => {
    const sorted = sort?.column === column;
    return [
      { label: 'Sort ascending', disabled: !!sorted && !sort?.desc, onSelect: () => setSort(name, { column, desc: false }) },
      { label: 'Sort descending', disabled: !!sorted && !!sort?.desc, onSelect: () => setSort(name, { column, desc: true }) },
      { label: 'Clear sort', disabled: !sorted, onSelect: () => setSort(name, null) },
      {
        label: 'Filter by this column…',
        onSelect: () => {
          setDraft((d) => ({ ...d, column }));
          setFilterOpen(true);
        },
      },
      { label: 'Copy column name', onSelect: () => void actions.copy(column, 'Column name') },
    ];
  };

  // What a right-click on a cell offers: the cell, its row, and the rows that share its value.
  const cellItems = (column: string, row: number, text: string | null): MenuItem[] => {
    const value = text ?? '';
    const missing = text === null;
    return [
      { label: 'Copy cell', disabled: missing, onSelect: () => void actions.copy(value, 'Cell') },
      { label: 'Copy row', onSelect: () => void actions.copyRow(name, row, sort, filters) },
      { label: missing ? 'Show rows where this is empty' : 'Filter by this value', onSelect: () => setFilters(name, [...filters, { column, op: missing ? 'is_null' : 'eq', value }]) },
      { label: missing ? 'Hide rows where this is empty' : 'Exclude this value', onSelect: () => setFilters(name, [...filters, { column, op: missing ? 'not_null' : 'neq', value }]) },
      { label: 'Copy column name', onSelect: () => void actions.copy(column, 'Column name') },
    ];
  };

  const failed = failure?.name === name ? failure.text : null;
  if (failed) {
    return (
      <div className="empty">
        <p>This table is not available.</p>
        <p className="hint">{failed}</p>
        <button className="btn" type="button" onClick={() => unpin(name)}>
          Unpin
        </button>
      </div>
    );
  }
  const table = info?.name === name ? info : null;
  if (!table) return <Loading label="Loading table" />;

  const rows = filtered ?? table.rows;
  const needsValue = needsValueOf(draft);

  return (
    <div className="tableview">
      <div className="toolbar">
        <Popover
          label="Filter rows"
          triggerClassName="btn"
          align="left"
          open={filterOpen}
          onOpenChange={setFilterOpen}
          trigger={
            <>
              <ListFilter size={13} strokeWidth={1.5} />
              Filter
              {filters.length > 0 && <span className="count">{filters.length}</span>}
            </>
          }
        >
          {(close) => (
            <div className="filter-pop">
              <div className="filter-form">
                <select value={draft.column} aria-label="Filter column" onChange={(e) => setDraft({ ...draft, column: e.target.value })}>
                  <option value="">Column…</option>
                  {table.columns.map((c) => (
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
                <button className="btn primary" type="button" onClick={addFilter} disabled={!draft.column}>
                  Add
                </button>
              </div>
              {filters.length ? (
                <ul className="filter-list">
                  {filters.map((f, i) => (
                    <li key={i}>
                      <span className="mono">{describe(f)}</span>
                      <button type="button" className="iconbtn" aria-label={`Remove filter ${describe(f)}`} onClick={() => removeFilter(i)}>
                        <X size={12} strokeWidth={1.5} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">No filters yet. DuckDB applies each one as you add it.</p>
              )}
              <button type="button" className="link close" onClick={close}>
                Done
              </button>
            </div>
          )}
        </Popover>
        {filters.map((f, i) => (
          <span key={i} className="chip">
            {describe(f)}
            <button type="button" aria-label={`Remove filter ${describe(f)}`} onClick={() => removeFilter(i)}>
              <X size={11} strokeWidth={2} />
            </button>
          </span>
        ))}
        <span className="sp" />
        <Menu
          label="Copy and export"
          triggerClassName="btn"
          trigger={
            <>
              <Copy size={13} strokeWidth={1.5} />
              Copy
            </>
          }
          items={[
            { label: 'Copy all as TSV', onSelect: () => void actions.copyTable(name, sort, filters, rows, '\t') },
            { label: 'Copy all as CSV', onSelect: () => void actions.copyTable(name, sort, filters, rows, ',') },
            { label: 'Copy query as SQL', onSelect: () => void actions.copy(queryToSql(name, sort, filters), 'Query') },
            { label: 'Export CSV…', onSelect: () => void actions.exportCsv(name, sort, filters, rows) },
          ]}
        />
      </div>

      <DataGrid
        name={name}
        rows={rows}
        columns={table.columns}
        sort={sort}
        filters={filters}
        version={dataVersion}
        onSort={(column) => toggleSort(name, column)}
        onHeaderMenu={(column, x, y) => setMenu({ x, y, column })}
        onCellMenu={(column, row, text, x, y) => setMenu({ x, y, column, row, text })}
      />

      <div className="foot">
        <span className="num">
          {formatInt(rows)} rows × {table.columns.length} columns
        </span>
        {sort && (
          <span>
            , sorted by {sort.column} {sort.desc ? '↓' : '↑'}
          </span>
        )}
        <span className="sp" />
        <button className="link" type="button" onClick={() => ask(tableAttachment(name), 'Make a chart of this table.')}>
          Chart this
        </button>
        <button className="link" type="button" onClick={() => ask(tableAttachment(name), 'What is in this table?')}>
          Ask about this table
        </button>
      </div>

      <ContextMenu at={menu} items={!menu ? [] : menu.row === undefined ? columnItems(menu.column) : cellItems(menu.column, menu.row, menu.text ?? null)} onClose={() => setMenu(null)} />
    </div>
  );
}
