import { ChevronLeft, FileText, Layers, Table2 } from 'lucide-react';

import { formatBytes } from '../lib/format';
import { api } from '../lib/ipc';
import { KIND_LABEL } from '../lib/types';
import { useApp } from '../store/app';
import { ColumnHeader, Glyph, IconButton, joinPath, stripExtension } from './ui';

/** Everything the project can query: notebooks, files, connections, the catalog, and the outline. */
export function SourcesPane({ onCollapse }: { onCollapse: () => void }) {
  const project = useApp((s) => s.project);
  const catalog = useApp((s) => s.catalog);
  const nb = useApp((s) => s.nb);
  const activePin = useApp((s) => s.activePin);
  const pin = useApp((s) => s.pin);
  const act = useApp((s) => s.act);
  const openPath = nb?.path ?? null;

  return (
    <div className="pane">
      <ColumnHeader title="Sources">
        <IconButton label="Collapse Sources" onClick={onCollapse}>
          <ChevronLeft size={14} strokeWidth={1.5} />
        </IconButton>
      </ColumnHeader>
      <div className="pane-body">
        <section className="sec">
          <h3>Notebooks</h3>
          {project?.notebooks.length ? (
            project.notebooks.map((file) => {
              const path = joinPath(project.path, file);
              return (
                <button key={file} type="button" className={`row ${path === openPath ? 'on' : ''}`} onClick={() => act(api.openNotebook(path))}>
                  <FileText size={15} strokeWidth={1.5} />
                  <span className="rname">{stripExtension(file)}</span>
                </button>
              );
            })
          ) : (
            <p className="hint">No notebooks in this folder yet.</p>
          )}
        </section>

        <section className="sec">
          <h3>Data files</h3>
          {project?.files.length ? (
            project.files.map((file) => (
              <div key={file.path} className="row static" title={file.path}>
                <Table2 size={15} strokeWidth={1.5} />
                <span className="rname">{file.name}</span>
                <span className="meta">{formatBytes(file.size)}</span>
              </div>
            ))
          ) : (
            <p className="hint">No data files in this folder.</p>
          )}
        </section>

        <section className="sec">
          <h3>Connections</h3>
          <p className="hint">
            None yet. Attach one from a SQL cell, for example <code>ATTACH 'file.db' AS db (TYPE SQLITE)</code>.
          </p>
        </section>

        <section className="sec">
          <h3>Catalog</h3>
          {catalog.length ? (
            catalog.map((item) => (
              <button key={item.name} type="button" className={`row ${item.name === activePin ? 'on' : ''}`} onClick={() => pin(item.name)}>
                <Layers size={15} strokeWidth={1.5} />
                <span className="rname">{item.name}</span>
                <span className="meta">{item.kind}</span>
              </button>
            ))
          ) : (
            <p className="hint">Tables and views appear here once a cell creates them.</p>
          )}
        </section>

        <section className="sec">
          <h3>Outline</h3>
          {nb?.cells.map((cell, i) => (
            <button
              key={cell.id}
              type="button"
              className="row"
              onClick={() => document.getElementById(`cell-${cell.id}`)?.scrollIntoView({ block: 'nearest' })}
            >
              <span className="onum">{i + 1}</span>
              <Glyph state={cell.state} />
              <span className="okind">{KIND_LABEL[cell.kind]}</span>
              <span className="rname mono">{cell.name}</span>
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}
