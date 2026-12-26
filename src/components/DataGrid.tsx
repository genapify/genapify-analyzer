import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DataEditor, getDefaultTheme, GridCellKind, type CellArray, type DataEditorRef, type GetCellsThunk, type GridCell, type GridColumn, type Item, type Rectangle } from '@glideapps/glide-data-grid';
import type { Table } from 'apache-arrow';

import { cellText, cellValue, isNumericType, rawText, token } from '../lib/format';
import { api } from '../lib/ipc';
import type { ColumnInfo, Filter } from '../lib/types';
import { useDark } from '../lib/useDark';
import { useApp } from '../store/app';

const PAGE = 500;

/** A fetched page, and the version of the data it was fetched for. */
interface Page {
  table: Table;
  version: number;
}

interface Props {
  name: string;
  rows: number;
  columns: ColumnInfo[];
  sort: { column: string; desc: boolean } | null;
  filters: Filter[];
  /** Changes whenever the table's data may have changed. */
  version: number;
  onSort: (column: string) => void;
  /** A column header was right-clicked, at a point in the window. */
  onHeaderMenu: (column: string, x: number, y: number) => void;
  /** A cell was right-clicked: its column, its row, its text (or null), and the point in the window. */
  onCellMenu: (column: string, row: number, text: string | null, x: number, y: number) => void;
}

/**
 * A window onto the engine. Rows are fetched a page at a time as they scroll into
 * view; sorting and filtering are applied by DuckDB, not here.
 */
export function DataGrid({ name, rows, columns, sort, filters, version, onSort, onHeaderMenu, onCellMenu }: Props) {
  const dark = useDark();
  const wrap = useRef<HTMLDivElement>(null);
  const editor = useRef<DataEditorRef>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const widths = useApp((s) => s.columnWidths[name]);
  const setColumnWidth = useApp((s) => s.setColumnWidth);
  const pages = useRef(new Map<number, Page>());
  const pending = useRef(new Map<string, Promise<void>>());
  const generation = useRef(0);
  const visible = useRef<{ y: number; height: number } | null>(null);
  // Read by callbacks that must not change identity when the table's shape does.
  const shape = useRef({ rows, columns: columns.length });
  shape.current = { rows, columns: columns.length };
  // The version the data is at now, so that a page fetched for an older one is not shown.
  const current = useRef(version);
  current.current = version;

  const query = JSON.stringify({ name, sort, filters });

  /** Repaints what is on screen, which makes the grid ask for its cells again. */
  const damageVisible = useCallback(() => {
    const range = visible.current;
    if (!range) return;
    const cells: { cell: Item }[] = [];
    for (let r = range.y; r < Math.min(range.y + range.height, shape.current.rows); r++) {
      for (let c = 0; c < shape.current.columns; c++) cells.push({ cell: [c, r] });
    }
    editor.current?.updateCells(cells);
  }, []);

  /** Fetches a page for the current query and version, unless it is already here or on its way. */
  const load = useCallback(
    (page: number): Promise<void> => {
      const have = pages.current.get(page);
      if (have && have.version === version) return Promise.resolve();
      const key = `${page}@${version}`;
      const inflight = pending.current.get(key);
      if (inflight) return inflight;
      const gen = generation.current;
      const request = api
        .fetchTable({ name, offset: page * PAGE, limit: PAGE, sort, filters })
        .then((table) => {
          // The table, order or filter changed while this was loading, or the data was
          // replaced by a newer version.
          if (gen !== generation.current) return;
          if (version !== current.current) return;
          pages.current.set(page, { table, version });
          const cells: { cell: Item }[] = [];
          const first = page * PAGE;
          for (let r = first; r < Math.min(first + PAGE, shape.current.rows); r++) {
            for (let c = 0; c < table.schema.fields.length; c++) cells.push({ cell: [c, r] });
          }
          editor.current?.updateCells(cells);
        })
        .catch(() => undefined)
        .finally(() => {
          if (gen === generation.current) pending.current.delete(key);
        });
      pending.current.set(key, request);
      return request;
    },
    [name, sort, filters, version],
  );

  // A different table, order or filter means every page is wrong: start over.
  useEffect(() => {
    generation.current += 1;
    pages.current = new Map();
    pending.current = new Map();
    damageVisible();
  }, [query, damageVisible]);

  // The same query over new data: what is on screen is out of date, not missing.
  // The visible pages are fetched again and swapped in, so the grid does not blink.
  useEffect(() => {
    const range = visible.current;
    if (!range) return;
    for (let page = Math.floor(range.y / PAGE); page <= Math.floor((range.y + range.height - 1) / PAGE); page++) void load(page);
  }, [version, load]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const names = useMemo(() => columns.map((c) => c.name), [columns]);
  const gridColumns: GridColumn[] = useMemo(
    () =>
      names.map((field) => {
        const sorted = sort?.column === field;
        return {
          id: field,
          title: sorted ? `${field} ${sort.desc ? '↓' : '↑'}` : field,
          width: widths?.[field] ?? Math.min(260, Math.max(96, field.length * 8 + 44)),
          themeOverride: sorted ? { textHeader: token('--ink') } : undefined,
        };
      }),
    [names, widths, sort],
  );

  const nullColor = useMemo(() => token('--ink-3'), [dark]);

  const getCell = useCallback(
    ([col, row]: Item): GridCell => {
      const page = Math.floor(row / PAGE);
      const entry = pages.current.get(page);
      if (!entry) {
        queueMicrotask(() => void load(page));
        return { kind: GridCellKind.Loading, allowOverlay: false };
      }
      return gridCell(entry.table, col, row, cellText, nullColor);
    },
    [load, nullColor],
  );

  // Copying a selection that runs past the loaded pages, or over pages that are
  // out of date: the grid waits for the thunk, the pages arrive, and what is
  // copied is the data, not the formatted text the grid shows.
  const getCellsForSelection = useCallback(
    (rect: Rectangle, signal: AbortSignal): CellArray | GetCellsThunk => {
      const last = Math.min(rect.y + rect.height - 1, shape.current.rows - 1);
      const missing: number[] = [];
      for (let page = Math.floor(rect.y / PAGE); page <= Math.floor(last / PAGE); page++) {
        const have = pages.current.get(page);
        if (!have || have.version !== version) missing.push(page);
      }
      const build = (): CellArray => {
        const out: GridCell[][] = [];
        for (let r = rect.y; r <= last; r++) {
          const table = pages.current.get(Math.floor(r / PAGE))?.table;
          const line: GridCell[] = [];
          for (let c = rect.x; c < rect.x + rect.width; c++) {
            line.push(table ? gridCell(table, c, r, rawText, nullColor, false) : { kind: GridCellKind.Loading, allowOverlay: false });
          }
          out.push(line);
        }
        return out;
      };
      if (missing.length === 0) return build();
      return async () => {
        await Promise.all(missing.map((page) => load(page)));
        return signal.aborted ? [] : build();
      };
    },
    [load, version, nullColor],
  );

  const gridTheme = useMemo(
    () => ({
      ...getDefaultTheme(),
      fontFamily: 'IBM Plex Sans',
      bgCell: token('--panel'),
      bgCellMedium: token('--panel'),
      bgHeader: token('--panel'),
      bgHeaderHasFocus: token('--hover'),
      bgHeaderHovered: token('--hover'),
      textDark: token('--ink'),
      textMedium: token('--ink-2'),
      textLight: token('--ink-3'),
      textHeader: token('--ink-3'),
      textHeaderSelected: token('--ink'),
      borderColor: token('--line'),
      accentColor: token('--accent'),
      accentLight: token('--accent-soft'),
      accentFg: token('--on-accent'),
      linkColor: token('--accent'),
      baseFontStyle: '13px 18px IBM Plex Sans',
      headerFontStyle: '500 11px 18px IBM Plex Sans',
      markerFontStyle: '11px 18px IBM Plex Sans',
      cellHorizontalPadding: 10,
      cellVerticalPadding: 0,
    }),
    [dark],
  );

  return (
    <div className="grid-wrap" ref={wrap}>
      {size.width > 0 && size.height > 0 && (
        <DataEditor
          ref={editor}
          columns={gridColumns}
          rows={rows}
          getCellContent={getCell}
          getCellsForSelection={getCellsForSelection}
          onVisibleRegionChanged={(range) => {
            visible.current = { y: range.y, height: range.height };
            for (let page = Math.floor(range.y / PAGE); page <= Math.floor((range.y + range.height - 1) / PAGE); page++) void load(page);
          }}
          rowMarkers="number"
          rowMarkerStartIndex={1}
          onHeaderClicked={(col) => onSort(names[col])}
          onCellContextMenu={([col, row], event) => {
            event.preventDefault();
            const box = wrap.current?.querySelector('canvas')?.getBoundingClientRect();
            const entry = pages.current.get(Math.floor(row / PAGE));
            if (!box || !entry) return;
            const value = cellValue(entry.table.getChildAt(col), row % PAGE, entry.table.schema.fields[col].type);
            const text = value === null || value === undefined ? null : rawText(value);
            onCellMenu(names[col], row, text, box.left + event.localEventX, box.top + event.localEventY);
          }}
          onHeaderContextMenu={(col, event) => {
            event.preventDefault();
            const box = wrap.current?.querySelector('canvas')?.getBoundingClientRect();
            if (box) onHeaderMenu(names[col], box.left + event.localEventX, box.top + event.localEventY);
          }}
          onColumnResize={(_column, newSize, col) => setColumnWidth(name, names[col], newSize)}
          theme={gridTheme}
          rowHeight={24}
          headerHeight={28}
          width={size.width}
          height={size.height}
        />
      )}
    </div>
  );
}

/** One grid cell. `showNull` draws a missing value as the word "null"; a copy leaves the cell empty. */
function gridCell(table: Table, col: number, row: number, text: (value: unknown) => string, nullColor: string, showNull = true): GridCell {
  const field = table.schema.fields[col];
  if (!field) return { kind: GridCellKind.Loading, allowOverlay: false };
  const value = cellValue(table.getChildAt(col), row % PAGE, field.type);
  if (value === null || value === undefined) {
    return {
      kind: GridCellKind.Text,
      data: '',
      displayData: showNull ? 'null' : '',
      allowOverlay: false,
      readonly: true,
      themeOverride: showNull ? { textDark: nullColor } : undefined,
    };
  }
  const shown = text(value);
  return {
    kind: GridCellKind.Text,
    data: shown,
    displayData: shown,
    allowOverlay: false,
    readonly: true,
    contentAlign: isNumericType(field.type) ? 'right' : 'left',
  };
}
