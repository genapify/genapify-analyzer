import { useEffect, useState, type ReactNode } from 'react';

import * as actions from '../lib/actions';
import { api } from '../lib/ipc';
import type { Aggregate, ChartMark, ChartOrder, ChartSpec, TableInfo, TimeUnit } from '../lib/types';
import { useApp } from '../store/app';
import { ChartFigure } from './ChartFigure';
import { Loading } from './ui';

const MARKS: [ChartMark, string][] = [
  ['bar', 'Bar'],
  ['line', 'Line'],
  ['point', 'Point'],
  ['area', 'Area'],
];
const AGGREGATES: [Aggregate, string][] = [
  ['none', 'None'],
  ['sum', 'Sum'],
  ['avg', 'Average'],
  ['median', 'Median'],
  ['min', 'Min'],
  ['max', 'Max'],
];
const UNITS: [TimeUnit, string][] = [
  ['none', 'Exact date'],
  ['day', 'Day'],
  ['week', 'Week'],
  ['month', 'Month'],
  ['quarter', 'Quarter'],
  ['year', 'Year'],
];

const ORDERS: [ChartOrder, string][] = [
  ['none', 'As the data comes'],
  ['value_desc', 'Largest value first'],
  ['value_asc', 'Smallest value first'],
  ['label', 'By label'],
];

const isNumeric = (type: string) => /int|float|double|decimal/i.test(type);
const isTemporal = (type: string) => /date|time/i.test(type);

function defaults(name: string, info: TableInfo): ChartSpec {
  const x = info.columns[0];
  const numeric = info.columns.find((c) => isNumeric(c.type) && c.name !== x?.name);
  const temporal = !!x && isTemporal(x.type);
  return {
    source: name,
    mark: 'bar',
    x: x?.name ?? '',
    y: numeric?.name ?? null,
    color: null,
    aggregate: numeric && (temporal || info.rows > 60) ? 'sum' : 'none',
    time_unit: temporal ? 'month' : null,
    title: null,
    sort: 'none',
    horizontal: false,
    stacked: true,
  };
}

/** Builds a chart over the pinned table, and can save it as a chart cell. */
export function ChartBuilder({ name }: { name: string }) {
  const target = useApp((s) => s.builderCell);
  const drafts = useApp((s) => s.chartDrafts);
  const setChartDraft = useApp((s) => s.setChartDraft);
  const editChart = useApp((s) => s.editChart);
  const dataVersion = useApp((s) => s.dataVersion);
  const cells = useApp((s) => s.nb?.cells);
  const [info, setInfo] = useState<TableInfo | null>(null);
  const [failure, setFailure] = useState<{ name: string; text: string } | null>(null);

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

  const failed = failure?.name === name ? failure.text : null;
  if (failed) return <p className="hint pad error-text">{failed}</p>;
  const table = info?.name === name ? info : null;
  if (!table) return <Loading label="Loading columns" />;

  // The draft lives in the store, so it survives a trip to another view or tab.
  const draft = drafts[name] ?? defaults(name, table);
  const set = (patch: Partial<ChartSpec>) => setChartDraft({ ...draft, ...patch });
  const counting = draft.aggregate === 'count';
  const xType = table.columns.find((c) => c.name === draft.x)?.type ?? '';
  const temporal = isTemporal(xType);
  const unit = temporal ? (draft.time_unit ?? 'none') : 'none';
  const valid = !!draft.x && (counting || !!draft.y);

  const editing = target ? cells?.find((c) => c.id === target) : undefined;
  const number = editing && cells ? cells.indexOf(editing) + 1 : 0;
  const changed = !!editing && JSON.stringify(editing.chart) !== JSON.stringify(draft);

  const save = (asNewCell: boolean) => {
    if (!asNewCell && target) {
      void actions.applyChart(target, draft).then((ok) => ok && editChart(null));
      return;
    }
    void actions.addChartCell(draft).then(() => editChart(null));
  };

  return (
    <div className="builder-wrap">
      {editing && (
        <div className="banner">
          <span>Editing the chart in cell {number}</span>
          {changed && <span className="tag">unsaved changes</span>}
        </div>
      )}
      <div className="builder">
        <Field label="Mark">
          <select value={draft.mark} onChange={(e) => set({ mark: e.target.value as ChartMark })}>
            {MARKS.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="X">
          <select value={draft.x} onChange={(e) => set({ x: e.target.value })}>
            <option value="">Column…</option>
            {table.columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Y">
          <select
            value={counting ? '' : (draft.y ?? '')}
            onChange={(e) => set(e.target.value ? { y: e.target.value, aggregate: counting ? 'sum' : draft.aggregate } : { y: null, aggregate: 'count' })}
          >
            <option value="">Count of rows</option>
            {table.columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Aggregation">
          <select value={draft.aggregate} disabled={counting} onChange={(e) => set({ aggregate: e.target.value as Aggregate })}>
            {AGGREGATES.map(([id, label]) => (
              <option key={id} value={id} disabled={id === 'none' && unit !== 'none'}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Colour">
          <select value={draft.color ?? ''} onChange={(e) => set({ color: e.target.value || null })}>
            <option value="">None</option>
            {table.columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        {temporal && (
          <Field label="Time unit">
            <select
              value={unit}
              onChange={(e) => {
                const next = e.target.value as TimeUnit;
                set({ time_unit: next, aggregate: next !== 'none' && draft.aggregate === 'none' ? 'sum' : draft.aggregate });
              }}
            >
              {UNITS.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        )}
        {(draft.mark === 'bar' || draft.mark === 'point') && (
          <Field label="Order">
            <select value={draft.sort} onChange={(e) => set({ sort: e.target.value as ChartOrder })}>
              {ORDERS.map(([id, label]) => (
                <option key={id} value={id} disabled={id === 'label' && xType !== '' && !/char|text|string|bool/i.test(xType)}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        )}
        {draft.mark === 'bar' && (
          <Field label="Direction">
            <select value={draft.horizontal ? 'horizontal' : 'vertical'} onChange={(e) => set({ horizontal: e.target.value === 'horizontal' })}>
              <option value="vertical">Upright</option>
              <option value="horizontal">Sideways</option>
            </select>
          </Field>
        )}
        {draft.mark === 'bar' && draft.color && (
          <Field label="Bars">
            <select value={draft.stacked ? 'stacked' : 'grouped'} onChange={(e) => set({ stacked: e.target.value === 'stacked' })}>
              <option value="stacked">Stacked</option>
              <option value="grouped">Side by side</option>
            </select>
          </Field>
        )}
        <Field label="Title">
          <input value={draft.title ?? ''} placeholder="None" onChange={(e) => set({ title: e.target.value || null })} />
        </Field>
      </div>

      {valid ? <ChartFigure spec={draft} height={240} /> : <p className="hint pad">Pick a column for X and for Y.</p>}

      <div className="foot">
        {target && (
          <button className="link" type="button" onClick={() => editChart(null)}>
            Cancel
          </button>
        )}
        <span className="sp" />
        {target && (
          <button className="btn" type="button" disabled={!valid} onClick={() => save(false)}>
            Apply to cell
          </button>
        )}
        <button className={target ? 'btn' : 'btn primary'} type="button" disabled={!valid} onClick={() => save(true)}>
          Add to notebook
        </button>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
