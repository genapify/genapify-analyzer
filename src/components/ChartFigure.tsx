import { useEffect, useRef, useState } from 'react';
import type { Table } from 'apache-arrow';

import { cellNumber, cellValue, isNumericType, isTemporalType, token } from '../lib/format';
import { api } from '../lib/ipc';
import { assignSeries, OTHER, SERIES_SLOTS, slotsOf } from '../lib/series';
import type { ChartSpec } from '../lib/types';
import { useDark } from '../lib/useDark';
import { useApp } from '../store/app';

const SERIES = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];

/**
 * Draws a chart cell's spec. The engine runs the query and returns x, colour and y;
 * this turns those rows into a Vega-Lite spec and renders it.
 */
export function ChartFigure({ spec, height = 220 }: { spec: ChartSpec; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const dark = useDark();
  // The chart is redrawn when its data may have changed, not only when its spec does.
  const version = useApp((s) => s.dataVersion);
  const [error, setError] = useState<string | null>(null);
  const key = `${JSON.stringify(spec)}|${dark}|${version}`;

  useEffect(() => {
    let live = true;
    let view: { finalize: () => void } | null = null;
    setError(null);
    (async () => {
      const table = await api.chartData(spec);
      const { default: vegaEmbed } = await import('vega-embed');
      if (!live || !ref.current) return;
      // Bars that run sideways need a row each, however many categories there are.
      ref.current.style.minHeight = `${spec.horizontal ? Math.max(height, categoryCount(table) * 26) : height}px`;
      view = await vegaEmbed(ref.current, buildSpec(spec, table, height) as never, { actions: false, renderer: 'canvas' });
    })().catch((err) => live && setError(String(err)));
    return () => {
      live = false;
      view?.finalize();
    };
    // The spec is rebuilt whenever its content, the theme or the data behind it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (error) return <p className="hint error-text">{error}</p>;
  return <div className="fig" ref={ref} style={{ minHeight: height }} />;
}

/** A value JSON can hold: BigInt becomes a number, and other objects become numbers or text. */
function plain(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) return cellNumber(value) ?? String(value);
  return value;
}

/** How many distinct values the x column has. */
function categoryCount(table: Table): number {
  const xs = table.getChild('x');
  return new Set(Array.from({ length: table.numRows }, (_, i) => String(xs?.get(i)))).size;
}

/** The rows in the order the chart draws them: as the engine returned them, by value, or by label. */
function orderValues(values: Record<string, unknown>[], order: ChartSpec['sort']): Record<string, unknown>[] {
  if (order === 'none') return values;
  const totals = new Map<string, number>();
  for (const row of values) {
    const key = String(row.x);
    totals.set(key, (totals.get(key) ?? 0) + (typeof row.y === 'number' ? row.y : 0));
  }
  const rank = new Map(
    [...totals.keys()]
      .sort((a, b) => (order === 'label' ? a.localeCompare(b) : order === 'value_asc' ? totals.get(a)! - totals.get(b)! : totals.get(b)! - totals.get(a)!))
      .map((key, i) => [key, i]),
  );
  return [...values].sort((a, b) => rank.get(String(a.x))! - rank.get(String(b.x))!);
}

function buildSpec(spec: ChartSpec, table: Table, height: number) {
  const xField = table.schema.fields.find((f) => f.name === 'x');
  const yField = table.schema.fields.find((f) => f.name === 'y');
  if (!xField || !yField) throw new Error('the chart query returned no x or y column');
  const hasColor = table.schema.fields.some((f) => f.name === 'color');
  const xs = table.getChild('x');
  const ys = table.getChild('y');
  const colors = table.getChild('color');

  const values: Record<string, unknown>[] = [];
  for (let i = 0; i < table.numRows; i++) {
    const row: Record<string, unknown> = { x: plain(cellValue(xs, i, xField.type)), y: cellNumber(ys?.get(i)) };
    if (hasColor) row.color = plain(colors?.get(i));
    values.push(row);
  }

  // Each series keeps its colour between runs; the ones past the palette become "Other".
  const categoryOf = (value: unknown) => (value === null || value === undefined ? '(missing)' : String(value));
  let scale: { domain: string[]; range: string[] } | undefined;
  if (hasColor) {
    const categories = values.map((row) => categoryOf(row.color));
    const { domain, slots } = slotsOf(assignSeries(`${spec.source}|${spec.color}`, categories), categories);
    values.forEach((row) => {
      if (!domain.includes(categoryOf(row.color))) row.color = OTHER;
    });
    scale = { domain, range: slots.map((slot) => (slot < SERIES_SLOTS ? token(SERIES[slot]) : token('--ink-3'))) };
  }

  const xType = isTemporalType(xField.type) ? 'temporal' : isNumericType(xField.type) ? 'quantitative' : 'nominal';
  const ordered = orderValues(values, spec.sort);
  const ink = token('--ink-2');
  const mark =
    spec.mark === 'bar'
      ? { type: 'bar', tooltip: true, cornerRadiusEnd: 4 }
      : spec.mark === 'line'
        ? { type: 'line', tooltip: true }
        : spec.mark === 'area'
          ? { type: 'area', tooltip: true, opacity: 0.25, line: { opacity: 1 } }
          : { type: 'point', tooltip: true, filled: true, size: 64 };

  const yTitle = spec.aggregate === 'count' ? 'count' : spec.aggregate === 'none' ? (spec.y ?? 'y') : `${spec.aggregate} of ${spec.y ?? 'y'}`;
  const category = {
    field: 'x',
    type: xType,
    title: spec.x,
    // Categories keep the order of the data. Sideways, their labels always read flat.
    sort: xType === 'nominal' ? null : undefined,
    axis: {
      // Upright, categories are left to rotate their labels when they would collide; scales read flat.
      labelAngle: xType === 'nominal' && !spec.horizontal ? undefined : 0,
      labelColor: ink,
      titleColor: ink,
      gridColor: token('--grid'),
      domainColor: token('--axis'),
      tickColor: token('--axis'),
    },
  };
  const value = {
    field: 'y',
    type: 'quantitative',
    title: yTitle,
    axis: { labelColor: ink, titleColor: ink, gridColor: token('--grid'), domain: false, tickSize: 0, format: '~s' },
  };
  // Bars and areas stack their series; unstacked, the bars of a category sit side by side.
  const stack = spec.mark === 'bar' || spec.mark === 'area' ? (spec.stacked ? 'zero' : null) : undefined;
  const encoding: Record<string, unknown> = spec.horizontal
    ? { x: { ...value, stack }, y: category }
    : { x: category, y: { ...value, stack } };
  if (scale) encoding.color = { field: 'color', type: 'nominal', title: spec.color, scale };
  else encoding.color = { value: token('--s1') };

  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    title: spec.title?.trim() || undefined,
    data: { values: ordered },
    mark,
    encoding,
    width: 'container',
    height,
    autosize: { type: 'fit', contains: 'padding' },
    config: {
      font: 'IBM Plex Sans',
      background: 'transparent',
      view: { stroke: 'transparent' },
      legend: { labelColor: ink, titleColor: ink },
      title: { color: token('--ink'), fontWeight: 500, fontSize: 13, anchor: 'start', offset: 8 },
    },
  };
}
