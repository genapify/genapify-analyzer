import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import type { Table } from 'apache-arrow';

import * as actions from '../lib/actions';
import { cellText, cellValue, formatInt, isNumericType, token } from '../lib/format';
import { api } from '../lib/ipc';
import type { Cell, Output } from '../lib/types';
import { useDark } from '../lib/useDark';
import { useApp } from '../store/app';
import { Loading } from './ui';

const PREVIEW_ROWS = 5;
/** How tall printed output is before it is cut off, in pixels. Matches `.out-text` in the stylesheet. */
const TEXT_CAP = 240;

export function CellOutputs({ cell, outputs }: { cell: Cell; outputs: Output[] }) {
  if (!outputs.length) return null;
  const dim = cell.state === 'stale' || cell.state === 'blocked' || cell.state === 'error';
  return (
    <div className={`outs ${dim ? 'dim' : ''}`}>
      {outputs.map((output, i) => (
        <OutputView key={i} output={output} stamp={cell.duration_ms} />
      ))}
    </div>
  );
}

function OutputView({ output, stamp }: { output: Output; stamp: number | null }) {
  switch (output.type) {
    case 'table':
      return <TablePreview output={output} stamp={stamp} />;
    case 'text':
      return <LongText text={output.text} />;
    case 'html':
      return <div className="out-html" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(output.html) }} />;
    case 'image':
      return <img className="out-img" src={`data:${output.mime};base64,${output.data}`} alt="" />;
    case 'svg':
      return <div className="out-svg" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(output.svg, { USE_PROFILES: { svg: true, html: true } }) }} />;
    case 'vega_lite':
      return <VegaLiteFigure spec={output.spec} />;
    case 'plotly':
      return <PlotlyFigure spec={output.spec} />;
    case 'error':
      return (
        <div className="out out-error">
          <div className="errbox">
            <strong>
              {output.ename}: {output.evalue}
            </strong>
            {output.traceback.length > 0 && <pre>{output.traceback.join('\n')}</pre>}
          </div>
          <div className="foot">
            <span className="sp" />
            <button className="link" type="button" onClick={() => void actions.copy([`${output.ename}: ${output.evalue}`, ...output.traceback].join('\n'), 'Error')}>
              Copy
            </button>
          </div>
        </div>
      );
  }
}

/** Printed output. Long output is cut to a few lines until it is asked for in full. */
function LongText({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  // Measured with the cap on, whatever state the output is in, so the toggle survives a re-run.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const before = el.style.maxHeight;
    el.style.maxHeight = `${TEXT_CAP}px`;
    setOverflows(el.scrollHeight > el.clientHeight + 1);
    el.style.maxHeight = before;
  }, [text]);

  return (
    <div className="out out-text-wrap">
      <pre ref={ref} className={`out-text ${expanded ? 'expanded' : ''}`}>
        {text}
      </pre>
      <div className="foot">
        <span className="sp" />
        {overflows && (
          <button className="link" type="button" onClick={() => setExpanded((was) => !was)}>
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}
        <button className="link" type="button" onClick={() => void actions.copy(text, 'Output')}>
          Copy
        </button>
      </div>
    </div>
  );
}

/** The first few rows of a result, with a link that pins the whole table to the Explorer. */
function TablePreview({ output, stamp }: { output: Extract<Output, { type: 'table' }>; stamp: number | null }) {
  const pin = useApp((s) => s.pin);
  const pinned = useApp((s) => s.activePin === output.name);
  const [table, setTable] = useState<Table | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setTable(null);
    setError(null);
    api
      .fetchTable({ name: output.name, offset: 0, limit: PREVIEW_ROWS })
      .then((t) => live && setTable(t))
      .catch((err) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [output.name, stamp]);

  return (
    <div className="out">
      {error ? <p className="hint">{error}</p> : table ? <MiniTable table={table} /> : <Loading label="Loading rows" />}
      <div className="foot">
        <span className="num">
          {formatInt(output.rows)} rows × {output.columns.length} columns
        </span>
        <span className="sp" />
        <button className="link" type="button" onClick={() => pin(output.name)}>
          {pinned ? 'Pinned' : 'Explore'}
        </button>
      </div>
    </div>
  );
}

export function MiniTable({ table }: { table: Table }) {
  const fields = table.schema.fields;
  return (
    <div className="tw">
      <table>
        <thead>
          <tr>
            {fields.map((f) => (
              <th key={f.name} className={isNumericType(f.type) ? 'num' : ''}>
                {f.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: table.numRows }, (_, r) => (
            <tr key={r}>
              {fields.map((f, c) => {
                const value = cellValue(table.getChildAt(c), r, f.type);
                return (
                  <td key={f.name} className={isNumericType(f.type) ? 'num' : ''}>
                    {value === null || value === undefined ? <span className="null">null</span> : cellText(value)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A Vega-Lite spec that came out of Python, for example from Altair. */
function VegaLiteFigure({ spec }: { spec: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let view: { finalize: () => void } | null = null;
    (async () => {
      const { default: vegaEmbed } = await import('vega-embed');
      if (!live || !ref.current) return;
      view = await vegaEmbed(ref.current, spec as never, { actions: false, renderer: 'canvas' });
    })().catch((err) => live && setError(String(err)));
    return () => {
      live = false;
      view?.finalize();
    };
  }, [spec]);

  if (error) return <p className="hint error-text">{error}</p>;
  return <div className="fig" ref={ref} />;
}

/** A Plotly figure. The library is large, so it is only loaded when one appears. */
function PlotlyFigure({ spec }: { spec: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  const dark = useDark();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let purge: (() => void) | null = null;
    (async () => {
      const { default: Plotly } = await import('plotly.js-dist-min');
      if (!live || !ref.current) return;
      const figure = spec as { data?: unknown; layout?: Record<string, unknown> };
      await Plotly.newPlot(
        ref.current,
        (figure.data ?? []) as never,
        { ...figure.layout, paper_bgcolor: 'transparent', plot_bgcolor: 'transparent', font: { color: token('--ink-2') } },
        { responsive: true, displayModeBar: false },
      );
      const el = ref.current;
      purge = () => Plotly.purge(el);
    })().catch((err) => live && setError(String(err)));
    return () => {
      live = false;
      purge?.();
    };
  }, [spec, dark]);

  if (error) return <p className="hint error-text">{error}</p>;
  return <div className="fig" ref={ref} />;
}
