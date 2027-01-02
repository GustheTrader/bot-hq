import { create } from 'zustand';
import type { ServerEvent } from '@shared/types';
import { useStore } from './store';

/** UI state for bot settings, app settings, the Tasks view and the theme. Kept apart from store.ts on purpose. */

export type Theme = 'system' | 'light' | 'dark';

/**
 * Colour palettes (styles/palettes.css). Each has a light and a dark look; Graphite is the original.
 * The colours here only paint the tiles in Settings and repeat values from that stylesheet: change both together.
 */
export const PALETTES = [
  { id: 'graphite', label: 'Graphite', light: { side: '#F5F5F5', pane: '#FFFFFF', ink: '#1C1C1C', bubble: '#1C1C1C' }, dark: { side: '#0E0E0E', pane: '#161616', accent: '#F5F5F5' } },
  { id: 'paper', label: 'Paper & Ink', light: { side: '#F1EADB', pane: '#FFFDF6', ink: '#221C35', bubble: '#C23A22' }, dark: { side: '#110F18', pane: '#1C1926', accent: '#EFE8D8' } },
  { id: 'tidepool', label: 'Tidepool', light: { side: '#E4EFEC', pane: '#FBFEFD', ink: '#0F2A2E', bubble: '#0E5A60' }, dark: { side: '#081113', pane: '#0F1E21', accent: '#7FD6CC' } },
  { id: 'ember', label: 'Ember', light: { side: '#F3E6DE', pane: '#FFFAF7', ink: '#2B1A1F', bubble: '#A93C22' }, dark: { side: '#130C0E', pane: '#20161A', accent: '#FF9166' } },
  { id: 'aurora', label: 'Aurora', light: { side: '#EAE8F7', pane: '#FDFCFF', ink: '#1D1838', bubble: '#4B3BC9' }, dark: { side: '#0A0914', pane: '#141126', accent: '#8EF0C0' } },
  { id: 'blueprint', label: 'Blueprint', light: { side: '#E0EAFB', pane: '#F9FBFF', ink: '#0E2A5C', bubble: '#1447C8' }, dark: { side: '#060E1E', pane: '#0C1830', accent: '#FFD25E' } },
] as const;
export type Palette = (typeof PALETTES)[number]['id'];
export type BotSettingsTab = 'general' | 'skills' | 'memories' | 'routines';
/**
 * GnoesisWork's sections (the full-page Work view): where to start, what needs the person, every task, projects,
 * the org chart, performance reviews, training (evals and skill versions), the four pillars, their git worktrees, the files bots made, and a bot's chat opened in place.
 */
export type WorkTab = 'launch' | 'attention' | 'all' | 'routines' | 'org' | 'performance' | 'training' | 'pillars' | 'projects' | 'worktrees' | 'github' | 'artifacts' | 'chat';
export type AppSection = 'general' | 'computer' | 'subscriptions' | 'models' | 'skills' | 'avatars' | 'personas' | 'wiki' | 'permissions' | 'access' | 'privacy' | 'boundaries' | 'secrets' | 'tokens' | 'apps' | 'backups' | 'audit' | 'bridge' | 'account';

export type CodeAppId = 't3' | 'opencode' | 'herdr' | 'cloudroom' | 'roam';
const LS_CODE_APP = 'grokbot.codeApp';
const readCodeApp = (): CodeAppId => {
  try { const v = localStorage.getItem(LS_CODE_APP); return v === 'opencode' || v === 'herdr' || v === 'cloudroom' || v === 'roam' ? v : 't3'; } catch { return 't3'; }
};

interface ConfigUI {
  botSettings: { botId: string; tab: BotSettingsTab } | null;
  appSettings: AppSection | null;
  /** The agent Settings → Skills opens on, when it was opened from that agent's settings. */
  skillsBotId: string | null;
  /** Text of a .env file dropped on a chat, for Settings → Secrets to show. Memory only, and cleared once read. */
  secretsDraft: string | null;
  /** The workspace Settings → Secrets opens on ('' = General), when it was opened from that workspace's boundaries. */
  secretsSpaceId: string;
  view: 'grok' | 'hermespi' | 'jobs' | 'chat' | 'tasks' | 'teams' | 'code' | 'revopt' | 'macro' | 'buildflow' | 'homeservice' | 'lostassets' | 'trading' | 'hq' | 'research' | 'opensky';
  workTab: WorkTab;
  /** A folder to start the next piece of work in (set by Clone / New worktree elsewhere; the composer picks it up). */
  launchFolder: string | null;
  setLaunchFolder(f: string | null): void;
  /** The Build-flow page to show (a path inside it, e.g. /projects/<id>); the Build-flow view opens there. */
  buildflowPath: string;
  openBuildflow(path?: string): void;
  /** The Code tool shown in the Code view (T3 Code, OpenCode or herdr); remembered on this device. */
  codeApp: CodeAppId;
  openCode(app: CodeAppId): void;
  theme: Theme;
  palette: Palette;
  /** Bumped by server events (tasks, memories) so open views refetch. Keys: 'tasks', 'memories:<botId>'. */
  versions: Record<string, number>;
  openBotSettings(botId: string, tab?: BotSettingsTab): void;
  closeBotSettings(): void;
  openAppSettings(section?: AppSection): void;
  openSecretsWith(text: string): void;
  openSecretsFor(spaceId: string): void;
  /** Settings → Skills with this agent picked (the agent's own settings close). */
  openSkillsFor(botId: string): void;
  closeAppSettings(): void;
  setView(v: ConfigUI['view']): void;
  setWorkTab(t: WorkTab): void;
  /** Shows the selected bot's chat: inside GnoesisWork when it is open, else in Bot HQ. */
  openChat(): void;
  setTheme(t: Theme): void;
  setPalette(p: Palette): void;
  bump(key: string): void;
}

const LS_THEME = 'grokbot.theme';
const readTheme = (): Theme => {
  try { const t = localStorage.getItem(LS_THEME); return t === 'light' || t === 'dark' ? t : 'system'; } catch { return 'system'; }
};

const LS_PALETTE = 'grokbot.palette';
const readPalette = (): Palette => {
  try { const p = localStorage.getItem(LS_PALETTE); return PALETTES.some((x) => x.id === p) ? (p as Palette) : 'graphite'; } catch { return 'graphite'; }
};

/** Graphite is the plain tokens, so it is the absence of the attribute. */
export function applyPalette(p: Palette) {
  if (p === 'graphite') delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = p;
}

const darkQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

export function applyTheme(t: Theme) {
  const resolved = t === 'system' ? (darkQuery?.matches ? 'dark' : 'light') : t;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

export const useConfigUI = create<ConfigUI>((set, get) => ({
  botSettings: null,
  skillsBotId: null,
  secretsDraft: null,
  secretsSpaceId: '',
  appSettings: null,
  // Bot HQ opens on Bot Central: the Grok sign-in first, then the lead bot.
  view: 'grok',
  workTab: 'launch',
  launchFolder: null,
  setLaunchFolder: (launchFolder) => set({ launchFolder }),
  theme: readTheme(),
  palette: readPalette(),
  versions: {},
  openBotSettings: (botId, tab = 'general') => set({ botSettings: { botId, tab } }),
  closeBotSettings: () => set({ botSettings: null }),
  openAppSettings: (section = 'general') => set({ appSettings: section, skillsBotId: null }),
  openSecretsWith: (text) => set({ appSettings: 'secrets', skillsBotId: null, secretsDraft: text, secretsSpaceId: '' }),
  openSecretsFor: (spaceId) => set({ appSettings: 'secrets', skillsBotId: null, secretsSpaceId: spaceId }),
  openSkillsFor: (botId) => set({ appSettings: 'skills', skillsBotId: botId, botSettings: null }),
  closeAppSettings: () => set({ appSettings: null }),
  setView: (view) => set({ view }),
  buildflowPath: '/',
  codeApp: readCodeApp(),
  openCode: (codeApp) => { try { localStorage.setItem(LS_CODE_APP, codeApp); } catch { /* ignore */ } set({ view: 'code', codeApp }); },
  openBuildflow: (path = '/') => set({ view: 'buildflow', buildflowPath: path.startsWith('/') ? path : `/${path}` }),
  setWorkTab: (workTab) => set({ workTab }),
  openChat: () => {
    // Bot Central's chat lives on its own page, with its run settings and crew; Hermes + Pi's with its jobs.
    const { bots, selectedBotId } = useStore.getState();
    const bot = bots.find((b) => b.id === selectedBotId);
    if (bot?.central) set({ view: 'grok' });
    else if (bot?.piDurable) set({ view: 'hermespi' });
    else if (get().view === 'tasks') set({ workTab: 'chat' });
    else set({ view: 'chat' });
  },
  setTheme: (theme) => {
    try { localStorage.setItem(LS_THEME, theme); } catch { /* ignore */ }
    applyTheme(theme);
    set({ theme });
  },
  setPalette: (palette) => {
    try { localStorage.setItem(LS_PALETTE, palette); } catch { /* ignore */ }
    applyPalette(palette);
    set({ palette });
  },
  bump: (key) => set({ versions: { ...get().versions, [key]: (get().versions[key] ?? 0) + 1 } }),
}));

// Apply the saved theme as early as possible, and follow the OS while on "system".
applyTheme(readTheme());
applyPalette(readPalette());
darkQuery?.addEventListener?.('change', () => { if (useConfigUI.getState().theme === 'system') applyTheme('system'); });

// store.ts forwards events it doesn't handle itself as a DOM event.
window.addEventListener('grokbot:event', (e) => {
  const ev = (e as CustomEvent<ServerEvent>).detail;
  const { bump } = useConfigUI.getState();
  if (ev.type === 'tasks') { bump('tasks'); bump(`tasks:${ev.botId}`); }
  if (ev.type === 'memories') bump(`memories:${ev.botId}`);
  if (ev.type === 'board') bump('board');
  if (ev.type === 'routines') bump('routines');
  if (ev.type === 'waiting') bump('waiting');
  if (ev.type === 'roster') bump('roster');
});

// Picking a bot anywhere (sidebar, search) goes to its chat; inside GnoesisWork the chat opens in place.
useStore.subscribe((s, prev) => {
  if (s.selectedBotId === prev.selectedBotId || !s.selectedBotId) return;
  // The app picking one itself (the first load, or the chosen bot is gone) is not a reason to leave the page.
  if (!s.bots.some((b) => b.id === prev.selectedBotId)) return;
  useConfigUI.getState().openChat();
});

export const useVersion = (key: string) => useConfigUI((s) => s.versions[key] ?? 0);
