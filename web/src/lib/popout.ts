import { useConfigUI, type WorkTab } from '../configStore';
import { useStore } from '../store';

/**
 * Pop-out windows: any view (a tool, a GnoesisWork page, a bot's chat) opens in its own browser window for a
 * second monitor. The window loads the same app with ?popout=1&view=…[&tab=…][&bot=…]; it shares the sign-in
 * cookie, so it gets the same live updates, and shows just that view without the sidebars or details panel.
 * It never saves UI state to browser storage (see store.ts), so the main window keeps its own.
 */

type View = ReturnType<typeof useConfigUI.getState>['view'];
const VIEWS: readonly View[] = ['grok', 'hermespi', 'jobs', 'chat', 'tasks', 'teams', 'code', 'revopt', 'macro', 'buildflow', 'homeservice', 'lostassets', 'trading', 'hq', 'research', 'opensky'];
const TABS: readonly WorkTab[] = ['launch', 'attention', 'all', 'routines', 'org', 'performance', 'pillars', 'projects', 'worktrees', 'github', 'artifacts', 'chat'];

const VIEW_NAMES: Partial<Record<View, string>> = { grok: 'Bot Central', hermespi: 'Hermes + Pi', jobs: 'Jobs', hq: 'HQ activity', code: 'Code', tasks: 'Work', teams: 'Teams', buildflow: 'Build-flow', homeservice: 'Home Service Team', lostassets: 'Lost Assets', macro: 'Macro/CRM/Call', revopt: 'RevOpt Admin', trading: 'Order Ticket', opensky: 'OpenSky' };
const TAB_NAMES: Partial<Record<WorkTab, string>> = { attention: 'Needs attention', all: 'All work', routines: 'Routine health', org: 'Org chart', performance: 'Performance', pillars: 'Four pillars', projects: 'Projects', worktrees: 'Worktrees', github: 'GitHub', artifacts: 'Artifacts' };

interface Target { view: View; tab?: WorkTab; bot?: string }

const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
/** True in a window opened by popOut(): no sidebar, just the one view. */
export const isPopout = params.get('popout') === '1';

/** What this pop-out window was opened to show (only ids and names from fixed lists are accepted). */
function readTarget(): Target | null {
  if (!isPopout) return null;
  const view = params.get('view') as View | null;
  if (!view || !VIEWS.includes(view)) return null;
  const tab = params.get('tab') as WorkTab | null;
  const bot = params.get('bot');
  return { view, tab: tab && TABS.includes(tab) ? tab : undefined, bot: bot && /^[\w-]{1,64}$/.test(bot) ? bot : undefined };
}

/** What is on screen now, as a target another window can open. */
export function currentTarget(): Target {
  const ui = useConfigUI.getState();
  const bot = useStore.getState().selectedBotId ?? undefined;
  if (ui.view === 'tasks') return { view: 'tasks', tab: ui.workTab === 'launch' ? 'launch' : ui.workTab, bot: ui.workTab === 'chat' ? bot : undefined };
  return { view: ui.view, bot: ui.view === 'chat' ? bot : undefined };
}

/** A short name for a target, for the window title. */
export function targetName(t: Target): string {
  const bot = t.bot ? useStore.getState().bots.find((b) => b.id === t.bot)?.name : undefined;
  if (bot) return bot;
  if (t.view === 'tasks' && t.tab && TAB_NAMES[t.tab]) return TAB_NAMES[t.tab]!;
  return VIEW_NAMES[t.view] ?? 'GnoesisBots';
}

export function popOutUrl(t: Target): string {
  const q = new URLSearchParams({ popout: '1', view: t.view });
  if (t.tab) q.set('tab', t.tab);
  if (t.bot) q.set('bot', t.bot);
  return `${window.location.origin}${window.location.pathname}?${q}`;
}

/** Opens the current view (or `t`) in its own window. The same view reuses its window instead of opening another. */
export function popOut(t: Target = currentTarget()) {
  const name = `bothq-${t.view}-${t.tab ?? ''}-${t.bot ?? ''}`.replace(/[^\w-]/g, '');
  const w = window.open(popOutUrl(t), name, 'popup,width=1280,height=860');
  w?.focus();
}

/** In a pop-out window: show the view it was opened for. Called once when the app starts. */
export function applyPopoutTarget() {
  const t = readTarget();
  if (!t) return;
  document.documentElement.classList.add('is-popout');
  // Select the bot first: selecting a bot switches to its chat, and the view set below then wins.
  if (t.bot) useStore.getState().selectBot(t.bot);
  const ui = useConfigUI.getState();
  ui.setView(t.view);
  if (t.view === 'tasks') ui.setWorkTab(t.tab ?? 'launch');
}
