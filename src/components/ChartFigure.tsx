import { useEffect, useRef, useState } from 'react';
import type { Table } from 'apache-arrow';

import { cellNumber, cellValue, isNumericType, isTemporalType, token } from '../lib/format';
import { api } from '../lib/ipc';
import type { ChartSpec } from '../lib/types';
import { useApp } from '../store/app';

const SERIES = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];

/**
 * Draws a chart cell's spec. The engine runs the query and returns x, colour and y;
 * this turns those rows into a Vega-Lite spec and renders it.
 */
export function ChartFigure({ spec, height = 220 }: { spec: ChartSpec; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const prefs = useApp((s) => s.prefs);
  const [error, setError] = useState<string | null>(null);
  const key = `${JSON.stringify(spec)}|${prefs.theme}|${prefs.density}`;

  useEffect(() => {
    let live = true;
    let view: { finalize: () => void } | null = null;
    setError(null);
    (async () => {
      const table = await api.chartData(spec);
      const { default: vegaEmbed } = await import('vega-embed');
      if (!live || !ref.current) return;
      view = await vegaEmbed(ref.current, buildSpec(spec, table, height) as never, { actions: false, renderer: 'canvas' });
    })().catch((err) => live && setError(String(err)));
    return () => {
      live = false;
      view?.finalize();
    };
    // The spec is rebuilt whenever its content, the theme or the density changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (error) return <p className="hint">{error}</p>;
  return <div className="fig" ref={ref} style={{ minHeight: height }} />;
}

/** A value JSON can hold: BigInt becomes a number, and other objects become numbers or text. */
function plain(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) return cellNumber(value) ?? String(value);
  return value;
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

  const xType = isTemporalType(xField.type) ? 'temporal' : isNumericType(xField.type) ? 'quantitative' : 'nominal';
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
  const encoding: Record<string, unknown> = {
    x: {
      field: 'x',
      type: xType,
      title: spec.x,
      axis: { labelAngle: 0, labelColor: ink, titleColor: ink, gridColor: token('--grid'), domainColor: token('--axis'), tickColor: token('--axis') },
    },
    y: {
      field: 'y',
      type: 'quantitative',
      title: yTitle,
      axis: { labelColor: ink, titleColor: ink, gridColor: token('--grid'), domain: false, tickSize: 0, format: '~s' },
    },
  };
  if (hasColor) encoding.color = { field: 'color', type: 'nominal', title: spec.color, scale: { range: SERIES.map(token) } };
  else encoding.color = { value: token('--s1') };

  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    data: { values },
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
    },
  };
}
