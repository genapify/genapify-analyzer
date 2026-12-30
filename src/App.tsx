import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Group, Panel, Separator, useGroupRef, usePanelRef, type Layout } from 'react-resizable-panels';
import { Database, Layers, List, MessageSquare, Table2, FileText } from 'lucide-react';

import { AssistantPane } from './components/AssistantPane';
import { AuthScreen } from './components/AuthScreen';
import { CommandPalette } from './components/CommandPalette';
import { DialogHost } from './components/Dialog';
import { ExplorerPane } from './components/ExplorerPane';
import { NotebookPane } from './components/NotebookPane';
import { PageShell } from './components/PageShell';
import { SourcesPane } from './components/SourcesPane';
import { StatusBar } from './components/StatusBar';
import { Toasts } from './components/Toasts';
import { TopBar } from './components/TopBar';
import { quit } from './lib/actions';
import { whenPresent } from './lib/cells';
import { useHotkeys } from './lib/hotkeys';
import { api } from './lib/ipc';
import { pageTitle } from './lib/pages';
import { useAgent } from './store/agent';
import { useApp, type PaneId } from './store/app';
import { useAuth } from './store/auth';

const RAIL = 36;
const LAYOUT_KEY = 'analyzer-layout-v1';

/** What each column puts its focus on when it is brought forward, best candidate first. */
const PANE_TARGETS: Record<PaneId, string[]> = {
  sources: ['#panel-sources .src-search input', '#panel-sources button'],
  notebook: ['#panel-notebook .cell.active .cm-content', '#panel-notebook .cell .cm-content', '#panel-notebook .cell', '#panel-notebook .nbtab.on'],
  explorer: ['#panel-explorer .grid-wrap canvas', '#panel-explorer .seg button.on:not(:disabled)', '#panel-explorer button'],
  assistant: ['#panel-assistant textarea'],
};

type Icon = typeof FileText;
const SECTIONS: [string, string, Icon][] = [
  ['notebooks', 'Notebooks', FileText],
  ['files', 'Data files', Table2],
  ['connections', 'Connections', Database],
  ['catalog', 'Catalog', Layers],
  ['outline', 'Outline', List],
];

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
  const panelCommand = useApp((s) => s.panelCommand);
  const focusRequest = useApp((s) => s.focusRequest);
  const page = useApp((s) => s.page);
  const session = useAuth((s) => s.session);
  const checked = useAuth((s) => s.checked);
  const groupRef = useGroupRef();
  const sourcesRef = usePanelRef();
  const assistantRef = usePanelRef();
  const [leftRail, setLeftRail] = useState(false);
  const [rightRail, setRightRail] = useState(false);
  const [section, setSection] = useState<string | null>(null);
  const nbName = useApp((s) => s.nb?.name);
  const dirty = useApp((s) => s.nb?.dirty);
  const projectName = useApp((s) => s.project?.name);
  const accountId = session?.account.id;
  const inWorkspace = !!session && !page;

  useHotkeys();

  // The window's title says what is open, and whether it is saved.
  useEffect(() => {
    if (!ready) return;
    const title = !session ? 'Analyzer' : [page ? pageTitle(page) : dirty ? `● ${nbName}` : nbName, projectName, 'Analyzer'].filter(Boolean).join(' — ');
    void getCurrentWindow().setTitle(title).catch(() => undefined);
  }, [ready, session, page, nbName, dirty, projectName]);

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    void useAuth.getState().init();
  }, []);

  // Preferences belong to the account, so the ones in effect follow whoever is signed in.
  useEffect(() => {
    useApp.getState().showPrefsFor(accountId);
  }, [accountId]);

  // The assistant listens for its own events, and knows what it can talk to.
  // Its conversations belong to the account, so it starts again when that changes.
  useEffect(() => {
    // Nothing of one account's conversation is kept for the next, or for the sign-in screen.
    useAgent.getState().reset();
    if (!accountId) return;
    // StrictMode runs this twice, so the listeners that arrive after the effect
    // was cancelled have to be stopped, not left behind.
    let cancelled = false;
    let off: (() => void) | undefined;
    void useAgent
      .getState()
      .listen()
      .then(async (stop) => {
        if (cancelled) {
          stop();
          return;
        }
        off = stop;
        // Listening comes first: starting up opens the last conversation, and
        // what it says about that has to be heard.
        await useAgent.getState().init();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      off?.();
    };
  }, [accountId]);

  // Put back the column widths from the last session.
  useEffect(() => {
    if (!ready || !inWorkspace) return;
    const saved = loadLayout();
    if (!saved) return;
    groupRef.current?.setLayout(saved.layout);
    sourcesRef.current?.resize(saved.sources);
    assistantRef.current?.resize(saved.assistant);
  }, [ready, inWorkspace, groupRef, sourcesRef, assistantRef]);

  // The window was asked to close with unsaved work in it.
  useEffect(() => {
    if (!ready) return;
    const unlisten = api.onQuit(() => void quit());
    return () => void unlisten.then((off) => off());
  }, [ready]);

  useEffect(() => {
    if (!panelCommand) return;
    const panel = panelCommand.side === 'left' ? sourcesRef : assistantRef;
    if (panelCommand.action === 'expand' || panel.current?.isCollapsed()) panel.current?.expand();
    else panel.current?.collapse();
  }, [panelCommand, sourcesRef, assistantRef]);

  useEffect(() => {
    if (!focusRequest) return;
    whenPresent(PANE_TARGETS[focusRequest.pane], (el) => el.focus());
  }, [focusRequest]);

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

  if (!ready || !checked) return <div className="boot">Starting…</div>;

  // Nobody is signed in: the account's pages are all there is to show.
  if (!session) {
    return (
      <div className="app">
        <AuthScreen />
        <Toasts />
        <DialogHost />
      </div>
    );
  }

  return (
    <div className="app">
      {page ? (
        <PageShell page={page} />
      ) : (
        <>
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
                <Rail
                  side="left"
                  items={SECTIONS}
                  onExpand={(id) => {
                    sourcesRef.current?.expand();
                    setSection(id);
                  }}
                />
              ) : (
                <SourcesPane onCollapse={() => sourcesRef.current?.collapse()} focusSection={section} onFocused={() => setSection(null)} />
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
                <Rail side="right" items={[['assistant', 'Assistant', MessageSquare]]} onExpand={() => assistantRef.current?.expand()} />
              ) : (
                <AssistantPane onCollapse={() => assistantRef.current?.collapse()} />
              )}
            </Panel>
          </Group>
          <StatusBar />
        </>
      )}
      <Toasts />
      <DialogHost />
      <CommandPalette />
    </div>
  );
}

function Rail({ side, items, onExpand }: { side: 'left' | 'right'; items: [string, string, Icon][]; onExpand: (id: string) => void }) {
  return (
    <div className={`rail ${side}`}>
      {items.map(([id, label, Icon]) => (
        <button key={id} type="button" onClick={() => onExpand(id)} aria-label={`Show ${label}`} title={label}>
          <Icon size={16} strokeWidth={1.5} />
        </button>
      ))}
    </div>
  );
}
