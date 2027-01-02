import { useEffect } from 'react';
import { startEvents } from './lib/events';
import { useStore } from './store';
import { CodeView } from './components/CodeView';
import { HqView, useActiveBotCount } from './components/HqView';
import { GrokCentralView } from './components/GrokCentralView';
import { HermesPiView } from './components/HermesPiView';
import { ChatView } from './components/ChatView';
import { ComputerViewer } from './components/ComputerViewer';
import { DetailsPanel } from './components/DetailsPanel';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { ConnectAppsModal } from './components/modals/ConnectAppsModal';
import { CreateBotModal } from './components/modals/CreateBotModal';
import { CreateGroupModal } from './components/modals/CreateGroupModal';
import { SearchModal } from './components/modals/SearchModal';
import { SpacesModal } from './components/modals/SpacesModal';
import { ConfigLayer } from './components/config/ConfigLayer';
import { useConfigUI } from './configStore';
import { lazyPage, preloadPages } from './lib/lazyPage';
import { applyPopoutTarget, currentTarget, isPopout, popOut, targetName } from './lib/popout';

// Bot Central and chats are what the app opens on, so they stay in the main file.
const GnoesisWork = lazyPage(() => import('./components/gnoesis/GnoesisWork'), 'GnoesisWork');
const MacroView = lazyPage(() => import('./components/MacroView'), 'MacroView');
const ResearchView = lazyPage(() => import('./components/ResearchView'), 'ResearchView');
const OpenSkyView = lazyPage(() => import('./components/OpenSkyView'), 'OpenSkyView');
const TeamsView = lazyPage(() => import('./components/TeamsView'), 'TeamsView');
const RevOptView = lazyPage(() => import('./components/RevOptView'), 'RevOptView');
const TradingView = lazyPage(() => import('./components/TradingView'), 'TradingView');
const BuildflowView = lazyPage(() => import('./components/BuildflowView'), 'BuildflowView');
const HomeServiceView = lazyPage(() => import('./components/BuildflowView'), 'HomeServiceView');
const LostAssetsView = lazyPage(() => import('./components/BuildflowView'), 'LostAssetsView');

function Shell() {
  const detailsOpen = useStore((s) => s.detailsOpen);
  const modal = useStore((s) => s.modal);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const hasBot = useStore((s) => !!s.selectedBotId);
  const view = useConfigUI((s) => s.view);
  const { needs } = useActiveBotCount();
  // In a pop-out window the title names what it shows, so windows on other monitors are easy to tell apart.
  // Read on any store change (bot names fill in once loaded) and when the Work page changes.
  const workTab = useConfigUI((s) => s.workTab);
  const storeTitle = useStore(() => (isPopout ? targetName(currentTarget()) : ''));
  const popTitle = isPopout ? targetName(currentTarget()) || storeTitle : '';

  // "(2) GnoesisBots" in the tab title: a bot waiting on you is visible even from another tab.
  useEffect(() => {
    const base = isPopout ? `${popTitle} · GnoesisBots` : 'GnoesisBots';
    document.title = needs > 0 ? `(${needs}) ${base}` : base;
    return () => { document.title = base; };
  }, [needs, popTitle, view, workTab]);

  useEffect(() => {
    applyPopoutTarget();
    const st = useStore.getState();
    st.loadBots().catch(console.error);
    st.loadComputer().catch(console.error);
    const stop = startEvents();
    const stopPreload = preloadPages();
    // OAuth popups post back here; refresh connection-dependent views and the open transcript.
    const onMsg = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type !== 'grokbot-connected') return;
      const s = useStore.getState();
      s.set({ connectionsVersion: s.connectionsVersion + 1 });
      if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    window.addEventListener('message', onMsg);
    return () => { stop(); stopPreload(); window.removeEventListener('message', onMsg); };
  }, []);

  // Global shortcuts: ⌘K search, ⌘B sidebar, ⇧⌘, details, ⌘N new bot.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const st = useStore.getState();
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === 'o') { e.preventDefault(); popOut(); return; }
      if (key === 'k') { e.preventDefault(); st.setModal(st.modal === 'search' ? null : 'search'); }
      else if (key === 'b') { e.preventDefault(); st.set({ sidebarCollapsed: !st.sidebarCollapsed }); }
      else if (e.shiftKey && (key === ',' || key === '<')) { e.preventDefault(); st.set({ detailsOpen: !st.detailsOpen }); }
      else if (key === ',') { e.preventDefault(); useConfigUI.getState().openAppSettings(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  // GnoesisWork (Work) takes the whole window, with its own sidebar and a way back to Bot HQ.
  if (view === 'tasks') {
    return (
      <>
        <GnoesisWork />
        {modal === 'search' && <SearchModal />}
        {modal === 'apps' && <ConnectAppsModal />}
        {modal === 'spaces' && <SpacesModal />}
        {modal === 'create' && <CreateBotModal />}
        {viewerOpen && <ComputerViewer />}
        <ConfigLayer />
      </>
    );
  }

  return (
    <div className={`app${collapsed ? ' is-sidebar-collapsed' : ''}${detailsOpen && hasBot && view === 'chat' ? ' has-details' : ''}`}>
      <Sidebar />
      {view === 'grok' ? <GrokCentralView /> : view === 'hermespi' ? <HermesPiView /> : view === 'code' ? <CodeView /> : view === 'teams' ? <TeamsView /> : view === 'revopt' ? <RevOptView /> : view === 'macro' ? <MacroView /> : view === 'buildflow' ? <BuildflowView /> : view === 'homeservice' ? <HomeServiceView /> : view === 'lostassets' ? <LostAssetsView /> : view === 'trading' ? <TradingView /> : view === 'hq' ? <HqView /> : view === 'research' ? <ResearchView /> : view === 'opensky' ? <OpenSkyView /> : <ChatView />}
      {detailsOpen && hasBot && view === 'chat' && <DetailsPanel />}
      {modal === 'create' && <CreateBotModal />}
      {modal === 'group' && <CreateGroupModal />}
      {modal === 'spaces' && <SpacesModal />}
      {modal === 'search' && <SearchModal />}
      {modal === 'apps' && <ConnectAppsModal />}
      {viewerOpen && <ComputerViewer />}
      <ConfigLayer />
    </div>
  );
}

export function App() {
  const authChecked = useStore((s) => s.authChecked);
  const user = useStore((s) => s.user);
  useEffect(() => { useStore.getState().checkAuth(); }, []);
  if (!authChecked) return <div className="boot" />;
  return user ? <Shell /> : <SignIn />;
}
