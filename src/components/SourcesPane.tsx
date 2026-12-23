import { useEffect, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Database, FileText, Layers, MoreHorizontal, Plus, Search, Table2, X } from 'lucide-react';

import * as actions from '../lib/actions';
import { focusCell } from '../lib/cells';
import { useDialog } from '../lib/dialog';
import { formatBytes, formatInt } from '../lib/format';
import { KIND_LABEL } from '../lib/types';
import { useApp } from '../store/app';
import { Menu, type MenuItem } from './Menu';
import { ColumnHeader, Glyph, IconButton, joinPath, stripExtension } from './ui';

const OPEN_KEY = 'analyzer-sources-v1';
const SECTION_IDS = ['notebooks', 'files', 'connections', 'catalog', 'outline'];

type Open = Record<string, boolean>;

function loadOpen(): Open {
  const all = Object.fromEntries(SECTION_IDS.map((id) => [id, true]));
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}');
    return Object.fromEntries(SECTION_IDS.map((id) => [id, saved[id] !== false]));
  } catch {
    return all;
  }
}

function saveOpen(open: Open): void {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(open));
  } catch {
    // Forgetting which sections were open is not worth reporting.
  }
}

/** A query that shows the start of a table. A name from an attached database is quoted part by part. */
const tableQuery = (name: string) => `SELECT * FROM ${name
  .split('.')
  .map((part) => `"${part.replace(/"/g, '""')}"`)
  .join('.')}\nLIMIT 100`;

interface Props {
  onCollapse: () => void;
  /** A section the user asked for from the collapsed rail. */
  focusSection: string | null;
  onFocused: () => void;
}

/** Everything the project can query: notebooks, files, connections, the catalog, and the outline. */
export function SourcesPane({ onCollapse, focusSection, onFocused }: Props) {
  const project = useApp((s) => s.project);
  const catalog = useApp((s) => s.catalog);
  const nb = useApp((s) => s.nb);
  const activePin = useApp((s) => s.activePin);
  const activeCell = useApp((s) => s.activeCell);
  const pin = useApp((s) => s.pin);
  const addConnection = useApp((s) => s.addConnection);
  const removeConnection = useApp((s) => s.removeConnection);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Open>(loadOpen);

  const toggle = (id: string) =>
    setOpen((was) => {
      const next = { ...was, [id]: !was[id] };
      saveOpen(next);
      return next;
    });

  useEffect(() => {
    if (!focusSection) return;
    setOpen((was) => {
      if (was[focusSection]) return was;
      const next = { ...was, [focusSection]: true };
      saveOpen(next);
      return next;
    });
    requestAnimationFrame(() => document.getElementById(`sec-${focusSection}`)?.scrollIntoView({ block: 'nearest' }));
    onFocused();
  }, [focusSection, onFocused]);

  const searching = query.trim().length > 0;
  const hit = (text: string) => !searching || text.toLowerCase().includes(query.trim().toLowerCase());
  const openPath = nb?.path ?? null;

  const notebooks = (project?.notebooks ?? []).filter(hit);
  const files = (project?.files ?? []).filter((f) => hit(f.name));
  const tables = catalog.filter((c) => hit(c.name));
  const connections = (project?.connections ?? []).filter((c) => hit(c.name));

  // A SQLite or DuckDB file is remembered with the project. A PostgreSQL string is used for this session only.
  const add = async () => {
    const values = await useDialog.getState().promptForm({
      title: 'Add connection',
      confirm: 'Connect',
      fields: [
        { key: 'kind', label: 'Type', kind: 'select', options: [['sqlite', 'SQLite file'], ['duckdb', 'DuckDB file'], ['postgres', 'PostgreSQL']] },
        { key: 'name', label: 'Name', kind: 'text', placeholder: 'db', hint: 'What you write in SQL, for example db.main.users.' },
        { key: 'path', label: 'File', kind: 'file', placeholder: 'data/sales.db', hint: 'Inside the project folder, or anywhere on disk.', when: (v) => v.kind !== 'postgres' },
        { key: 'dsn', label: 'Connection string', kind: 'password', placeholder: 'postgresql://user@host:5432/database', hint: 'Used now and not saved, so you will be asked for it again next time.', when: (v) => v.kind === 'postgres' },
      ],
    });
    if (values) await addConnection({ kind: values.kind, name: values.name, path: values.path, dsn: values.dsn });
  };
  const outline = (nb?.cells ?? []).map((cell, i) => ({ cell, i })).filter(({ cell, i }) => hit(cell.name) || hit(KIND_LABEL[cell.kind]) || hit(String(i + 1)));
  // While searching, only the sections with something to show stay.
  const show = (count: number) => !searching || count > 0;

  return (
    <div className="pane">
      <ColumnHeader title="Sources">
        <IconButton label="Collapse Sources" onClick={onCollapse}>
          <ChevronLeft size={14} strokeWidth={1.5} />
        </IconButton>
      </ColumnHeader>

      <div className="src-search">
        <Search size={13} strokeWidth={1.5} aria-hidden="true" />
        <input
          value={query}
          placeholder="Search sources"
          aria-label="Search sources"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
          }}
        />
        {searching && (
          <button type="button" className="iconbtn" aria-label="Clear search" onClick={() => setQuery('')}>
            <X size={12} strokeWidth={1.5} />
          </button>
        )}
      </div>

      <div className="pane-body">
        {show(notebooks.length) && (
          <Section id="notebooks" title="Notebooks" count={notebooks.length} open={open.notebooks} onToggle={() => toggle('notebooks')}>
            {notebooks.length ? (
              notebooks.map((file) => {
                const path = joinPath(project!.path, file);
                return (
                  <button key={file} type="button" className={`row ${path === openPath ? 'on' : ''}`} title={path} onClick={() => void actions.openNotebook(path)}>
                    <FileText size={15} strokeWidth={1.5} />
                    <span className="rname">{stripExtension(file)}</span>
                  </button>
                );
              })
            ) : (
              <p className="hint">No notebooks in this folder yet.</p>
            )}
          </Section>
        )}

        {show(files.length) && (
          <Section id="files" title="Data files" count={files.length} open={open.files} onToggle={() => toggle('files')}>
            {files.length ? (
              files.map((file) => {
                // A file the engine can read is a table like any other, under the name it has without its extension.
                const view = file.view;
                const items: MenuItem[] = [
                  ...(view
                    ? [
                        { label: 'Query', onSelect: () => void actions.addSqlCell(tableQuery(view)) },
                        { label: 'Explore', onSelect: () => pin(view) },
                      ]
                    : []),
                  { label: 'Copy name', onSelect: () => void actions.copy(file.name, 'File name') },
                ];
                const body = (
                  <>
                    <Table2 size={15} strokeWidth={1.5} />
                    <span className="rname">{file.name}</span>
                    <span className="meta">{formatBytes(file.size)}</span>
                  </>
                );
                return (
                  <div key={file.path} className="row has-menu" title={view ? `${file.path} — click to explore it as ${view}` : `${file.path} — attach it or read it from a SQL cell`}>
                    {view ? (
                      <button type="button" className="row-main" onClick={() => pin(view)}>
                        {body}
                      </button>
                    ) : (
                      <span className="row-main">{body}</span>
                    )}
                    <Menu label={`Actions for ${file.name}`} triggerClassName="iconbtn row-menu" trigger={<MoreHorizontal size={13} strokeWidth={1.5} />} items={items} />
                  </div>
                );
              })
            ) : (
              <p className="hint">No data files in this folder.</p>
            )}
          </Section>
        )}

        {show(connections.length) && (
          <Section id="connections" title="Connections" count={connections.length} open={open.connections} onToggle={() => toggle('connections')}>
            {connections.map((connection) => (
              <div key={connection.name} className="row has-menu" title={connection.path || 'Not saved with the project'}>
                <span className="row-main">
                  <Database size={15} strokeWidth={1.5} />
                  <span className="rname mono">{connection.name}</span>
                  <span className="meta">{connection.kind}</span>
                </span>
                <Menu
                  label={`Actions for ${connection.name}`}
                  triggerClassName="iconbtn row-menu"
                  trigger={<MoreHorizontal size={13} strokeWidth={1.5} />}
                  items={[{ label: 'Remove', danger: true, onSelect: () => void removeConnection(connection.name) }]}
                />
              </div>
            ))}
            <div className="sec-actions">
              <button type="button" className="btn" onClick={() => void add()}>
                <Plus size={13} strokeWidth={1.5} />
                Add connection
              </button>
            </div>
            {!connections.length && !searching && <p className="hint">A SQLite or DuckDB file is remembered with the project. A PostgreSQL string is used for this session only.</p>}
          </Section>
        )}

        {show(tables.length) && (
          <Section id="catalog" title="Catalog" count={tables.length} open={open.catalog} onToggle={() => toggle('catalog')}>
            {tables.length ? (
              tables.map((item) => {
                const items: MenuItem[] = [
                  { label: 'Query', onSelect: () => void actions.addSqlCell(tableQuery(item.name)) },
                  { label: 'Explore', onSelect: () => pin(item.name) },
                  { label: 'Copy name', onSelect: () => void actions.copy(item.name, 'Table name') },
                ];
                return (
                  <div key={item.name} className={`row has-menu ${item.name === activePin ? 'on' : ''}`}>
                    <button type="button" className="row-main" onClick={() => pin(item.name)}>
                      <Layers size={15} strokeWidth={1.5} />
                      <span className="rname">{item.name}</span>
                      <span className="meta num">{item.database ?? (item.rows === null ? item.kind : `${formatInt(item.rows)} rows`)}</span>
                    </button>
                    <Menu label={`Actions for ${item.name}`} triggerClassName="iconbtn row-menu" trigger={<MoreHorizontal size={13} strokeWidth={1.5} />} items={items} />
                  </div>
                );
              })
            ) : (
              <p className="hint">Tables and views appear here once a cell creates them.</p>
            )}
          </Section>
        )}

        {show(outline.length) && (
          <Section id="outline" title="Outline" count={outline.length} open={open.outline} onToggle={() => toggle('outline')}>
            {outline.length ? (
              outline.map(({ cell, i }) => (
                <button key={cell.id} type="button" className={`row ${cell.id === activeCell ? 'on' : ''}`} onClick={() => focusCell(cell.id)}>
                  <span className="onum">{i + 1}</span>
                  <Glyph state={cell.state} />
                  <span className="okind">{KIND_LABEL[cell.kind]}</span>
                  <span className="rname mono">{cell.name}</span>
                </button>
              ))
            ) : (
              <p className="hint">Cells appear here as you add them.</p>
            )}
          </Section>
        )}

        {searching && !notebooks.length && !files.length && !tables.length && !connections.length && !outline.length && <p className="hint pad">Nothing matches “{query.trim()}”.</p>}
      </div>
    </div>
  );
}

function Section({ id, title, count, open, onToggle, children }: { id: string; title: string; count: number; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section className={`sec ${open ? '' : 'closed'}`} id={`sec-${id}`}>
      <button type="button" className="sec-head" aria-expanded={open} onClick={onToggle}>
        <ChevronRight size={12} strokeWidth={2} className="sec-chevron" aria-hidden="true" />
        <span>{title}</span>
        <span className="sec-count num">{count}</span>
      </button>
      {open && children}
    </section>
  );
}
