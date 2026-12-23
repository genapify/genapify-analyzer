import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DataEditor, getDefaultTheme, GridCellKind, type DataEditorRef, type GridCell, type GridColumn, type Item } from '@glideapps/glide-data-grid';
import type { Table } from 'apache-arrow';

import { cellText, cellValue, isNumericType, token } from '../lib/format';
import { api } from '../lib/ipc';
import type { ColumnInfo, Filter } from '../lib/types';
import { useApp } from '../store/app';

const PAGE = 500;

interface Props {
  name: string;
  rows: number;
  columns: ColumnInfo[];
  sort: { column: string; desc: boolean } | null;
  filters: Filter[];
  onSort: (column: string) => void;
}

/**
 * A window onto the engine. Rows are fetched a page at a time as they scroll into
 * view; sorting and filtering are applied by DuckDB, not here.
 */
export function DataGrid({ name, rows, columns, sort, filters, onSort }: Props) {
  const prefs = useApp((s) => s.prefs);
  const wrap = useRef<HTMLDivElement>(null);
  const editor = useRef<DataEditorRef>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [widths, setWidths] = useState<Record<string, number>>({});
  const pages = useRef(new Map<number, Table>());
  const pending = useRef(new Set<number>());
  const [, redraw] = useState(0);

  const key = JSON.stringify({ name, sort, filters });

  // A different table, order or filter means every page is stale.
  useEffect(() => {
    pages.current = new Map();
    pending.current = new Set();
    redraw((n) => n + 1);
  }, [key]);

  const load = useCallback(
    (page: number) => {
      if (pages.current.has(page) || pending.current.has(page)) return;
      pending.current.add(page);
      api
        .fetchTable({ name, offset: page * PAGE, limit: PAGE, sort, filters })
        .then((table) => {
          pages.current.set(page, table);
          const cells: { cell: Item }[] = [];
          const first = page * PAGE;
          for (let r = first; r < Math.min(first + PAGE, rows); r++) {
            for (let c = 0; c < table.schema.fields.length; c++) cells.push({ cell: [c, r] });
          }
          editor.current?.updateCells(cells);
          redraw((n) => n + 1);
        })
        .catch(() => undefined)
        .finally(() => pending.current.delete(page));
    },
    [name, sort, filters, rows],
  );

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
          width: widths[field] ?? Math.min(260, Math.max(96, field.length * 8 + 44)),
          themeOverride: sorted ? { textHeader: token('--ink') } : undefined,
        };
      }),
    [names, widths, sort],
  );

  const getCell = useCallback(
    ([col, row]: Item): GridCell => {
      const page = Math.floor(row / PAGE);
      const table = pages.current.get(page);
      if (!table) {
        queueMicrotask(() => load(page));
        return { kind: GridCellKind.Loading, allowOverlay: false };
      }
      const field = table.schema.fields[col];
      const value = cellValue(table.getChildAt(col), row % PAGE, field.type);
      if (value === null || value === undefined) {
        return { kind: GridCellKind.Text, data: '', displayData: 'null', allowOverlay: false, readonly: true, themeOverride: { textDark: token('--ink-3') } };
      }
      const text = cellText(value);
      return {
        kind: GridCellKind.Text,
        data: text,
        displayData: text,
        allowOverlay: false,
        readonly: true,
        contentAlign: isNumericType(field.type) ? 'right' : 'left',
      };
    },
    [load],
  );

  const theme = useMemo(() => {
    const comfortable = prefs.density === 'comfortable';
    const line = comfortable ? '20px' : '18px';
    return {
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
      baseFontStyle: `${comfortable ? '14px' : '13px'} ${line} IBM Plex Sans`,
      headerFontStyle: `500 ${comfortable ? '12px' : '11px'} ${line} IBM Plex Sans`,
      markerFontStyle: `${comfortable ? '12px' : '11px'} ${line} IBM Plex Sans`,
      cellHorizontalPadding: 10,
      cellVerticalPadding: 0,
    };
  }, [prefs.density, prefs.theme]);

  return (
    <div className="grid-wrap" ref={wrap}>
      {size.width > 0 && size.height > 0 && (
        <DataEditor
          ref={editor}
          columns={gridColumns}
          rows={rows}
          getCellContent={getCell}
          getCellsForSelection
          rowMarkers="number"
          rowMarkerStartIndex={1}
          onHeaderClicked={(col) => onSort(names[col])}
          onColumnResize={(_column, newSize, col) => setWidths((w) => ({ ...w, [names[col]]: newSize }))}
          theme={theme}
          rowHeight={prefs.density === 'comfortable' ? 32 : 24}
          headerHeight={prefs.density === 'comfortable' ? 34 : 28}
          width={size.width}
          height={size.height}
        />
      )}
    </div>
  );
}
