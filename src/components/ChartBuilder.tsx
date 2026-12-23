import { useEffect, useState, type ReactNode } from 'react';

import { api } from '../lib/ipc';
import type { Aggregate, ChartMark, ChartSpec, TableInfo, TimeUnit } from '../lib/types';
import { useApp } from '../store/app';
import { ChartFigure } from './ChartFigure';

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
  };
}

/** Builds a chart over the pinned table, and can save it as a chart cell. */
export function ChartBuilder({ name }: { name: string }) {
  const target = useApp((s) => s.builder.cellId);
  const editChart = useApp((s) => s.editChart);
  const act = useApp((s) => s.act);
  const apply = useApp((s) => s.apply);
  const dataVersion = useApp((s) => s.dataVersion);
  const [info, setInfo] = useState<TableInfo | null>(null);
  const [draft, setDraft] = useState<ChartSpec | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setInfo(null);
    setError(null);
    api
      .tableInfo(name)
      .then((i) => {
        if (!live) return;
        setInfo(i);
        const preset = useApp.getState().builder.spec;
        setDraft(preset?.source === name ? preset : defaults(name, i));
      })
      .catch((err) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [name, target, dataVersion]);

  if (error) return <p className="hint pad">{error}</p>;
  if (!info || !draft) return <p className="hint pad">Loading…</p>;

  const set = (patch: Partial<ChartSpec>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const counting = draft.aggregate === 'count';
  const xType = info.columns.find((c) => c.name === draft.x)?.type ?? '';
  const temporal = isTemporal(xType);
  const unit = temporal ? (draft.time_unit ?? 'none') : 'none';
  const valid = !!draft.x && (counting || !!draft.y);

  const save = (asNewCell: boolean) => {
    if (!asNewCell && target) {
      void act(api.setChart(target, draft).then(() => editChart(null)));
      return;
    }
    void act(
      api.addCell('chart').then((view) => {
        apply(view);
        const cell = view.cells.find((c) => c.kind === 'chart' && !c.chart?.source);
        return cell ? api.setChart(cell.id, draft) : view;
      }),
    );
  };

  return (
    <div className="builder-wrap">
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
            {info.columns.map((c) => (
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
            {info.columns.map((c) => (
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
            {info.columns.map((c) => (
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
