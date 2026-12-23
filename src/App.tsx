import { useEffect, useState } from 'react';
import { Group, Panel, Separator, useGroupRef, usePanelRef, type Layout } from 'react-resizable-panels';
import { Database, Layers, List, MessageSquare, Table2, FileText } from 'lucide-react';

import { AssistantPane } from './components/AssistantPane';
import { ExplorerPane } from './components/ExplorerPane';
import { NotebookPane } from './components/NotebookPane';
import { SourcesPane } from './components/SourcesPane';
import { StatusBar } from './components/StatusBar';
import { TopBar } from './components/TopBar';
import { useApp } from './store/app';

const RAIL = 36;
const LAYOUT_KEY = 'analyzer-layout-v1';

interface SavedLayout {
  layout: Layout;
  sources: number;
  assistant: number;
}

function loadLayout(): SavedLayout | null {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function App() {
  const ready = useApp((s) => s.ready);
  const init = useApp((s) => s.init);
  const groupRef = useGroupRef();
  const sourcesRef = usePanelRef();
  const assistantRef = usePanelRef();
  const [leftRail, setLeftRail] = useState(false);
  const [rightRail, setRightRail] = useState(false);

  useEffect(() => {
    void init();
  }, [init]);

  // Put back the column widths from the last session.
  useEffect(() => {
    if (!ready) return;
    const saved = loadLayout();
    if (!saved) return;
    groupRef.current?.setLayout(saved.layout);
    sourcesRef.current?.resize(saved.sources);
    assistantRef.current?.resize(saved.assistant);
  }, [ready, groupRef, sourcesRef, assistantRef]);

  const saveLayout = (layout: Layout) => {
    const sources = sourcesRef.current?.getSize().inPixels;
    const assistant = assistantRef.current?.getSize().inPixels;
    if (!sources || !assistant) return;
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify({ layout, sources, assistant }));
    } catch {
      // Forgetting the layout is not worth reporting.
    }
  };

  if (!ready) return <div className="boot">Starting…</div>;

  return (
    <div className="app">
      <TopBar />
      <Group orientation="horizontal" className="cols" groupRef={groupRef} onLayoutChanged={saveLayout}>
        <Panel
          id="panel-sources"
          defaultSize={232}
          minSize={180}
          maxSize={420}
          collapsible
          collapsedSize={RAIL}
          groupResizeBehavior="preserve-pixel-size"
          panelRef={sourcesRef}
          onResize={(size) => setLeftRail(size.inPixels <= RAIL + 1)}
        >
          {leftRail ? (
            <Rail side="left" onExpand={() => sourcesRef.current?.expand()} items={[['Notebooks', FileText], ['Data files', Table2], ['Connections', Database], ['Catalog', Layers], ['Outline', List]]} />
          ) : (
            <SourcesPane onCollapse={() => sourcesRef.current?.collapse()} />
          )}
        </Panel>
        <Separator className="sep" />
        <Panel id="panel-notebook" defaultSize={520} minSize={360}>
          <NotebookPane />
        </Panel>
        <Separator className="sep" />
        <Panel id="panel-explorer" defaultSize={400} minSize={300}>
          <ExplorerPane />
        </Panel>
        <Separator className="sep" />
        <Panel
          id="panel-assistant"
          defaultSize={300}
          minSize={260}
          maxSize={480}
          collapsible
          collapsedSize={RAIL}
          groupResizeBehavior="preserve-pixel-size"
          panelRef={assistantRef}
          onResize={(size) => setRightRail(size.inPixels <= RAIL + 1)}
        >
          {rightRail ? (
            <Rail side="right" onExpand={() => assistantRef.current?.expand()} items={[['Assistant', MessageSquare]]} />
          ) : (
            <AssistantPane onCollapse={() => assistantRef.current?.collapse()} />
          )}
        </Panel>
      </Group>
      <StatusBar />
    </div>
  );
}

function Rail({ side, items, onExpand }: { side: 'left' | 'right'; items: [string, typeof FileText][]; onExpand: () => void }) {
  return (
    <div className={`rail ${side}`}>
      {items.map(([label, Icon]) => (
        <button key={label} type="button" onClick={onExpand} aria-label={`Show ${label}`} title={label}>
          <Icon size={16} strokeWidth={1.5} />
        </button>
      ))}
    </div>
  );
}
