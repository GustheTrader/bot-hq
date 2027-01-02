import { create } from 'zustand';
import type { Bot, ComputerState, LiveState, Routine, Row, ServerEvent, Space, User } from '@shared/types';
import { api } from './lib/api';

export type ModalKind = 'create' | 'search' | 'apps' | 'group' | 'spaces' | null;

interface Transcript { generation: number; bySeq: Record<number, Row>; loaded: boolean }

interface State {
  user: User | null;
  devLogin: boolean;
  passwordLogin: boolean;
  demoLogin: boolean;
  authChecked: boolean;

  bots: Bot[];
  /** Workspaces, one per business or project. */
  spaces: Space[];
  /** False until the first load of the workspaces has finished, well or not. */
  spacesLoaded: boolean;
  /** What the lists show: 'all', 'general', or a workspace id. A view filter only. */
  activeSpace: string;
  live: Record<string, LiveState>;
  selectedBotId: string | null;
  transcripts: Record<string, Transcript>;
  routines: Record<string, Routine[]>;
  /** Text added from the chat, waiting above each bot's message box (part of its draft). */
  quotes: Record<string, string[]>;
  /** Files added to each bot's next message. */
  attachments: Record<string, import('./lib/attachments').Attachment[]>;
  computer: ComputerState | null;
  /** Bumped on every `connections` event so open views can refetch. */
  connectionsVersion: number;
  sseConnected: boolean;

  detailsOpen: boolean;
  sidebarCollapsed: boolean;
  modal: ModalKind;
  viewerOpen: boolean;
  /** How the large computer view opens, and the mode it is in while open. */
  viewerMode: 'watch' | 'control';
  /** One line shown under the large computer view while the person is driving (e.g. a sign-in to finish). */
  viewerHint: string | null;

  checkAuth(): Promise<void>;
  loadBots(): Promise<void>;
  loadSpaces(): Promise<void>;
  selectBot(id: string): void;
  loadRows(id: string): Promise<void>;
  loadRoutines(id: string): Promise<void>;
  loadComputer(): Promise<void>;
  upsertRows(botId: string, generation: number, rows: Row[]): void;
  handleEvent(ev: ServerEvent): void;
  setModal(m: ModalKind): void;
  set(p: Partial<State>): void;
}

const LS_SELECTED = 'grokbot.selectedBot';
const LS_DETAILS = 'grokbot.detailsOpen';
const LS_SIDEBAR = 'grokbot.sidebarCollapsed';
const LS_SPACE = 'grokbot.activeSpace';
const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
// A pop-out window (lib/popout.ts) never writes these: they are shared with the main window, which would
// otherwise reopen on the popped-out bot or lose its sidebar setting.
const popoutWindow = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('popout') === '1';
const lsSet = (k: string, v: string) => { if (popoutWindow) return; try { localStorage.setItem(k, v); } catch { /* ignore */ } };

export const useStore = create<State>((set, get) => ({
  user: null,
  devLogin: false,
  passwordLogin: false,
  demoLogin: false,
  authChecked: false,
  bots: [],
  spaces: [],
  spacesLoaded: false,
  activeSpace: lsGet(LS_SPACE) ?? 'all',
  live: {},
  selectedBotId: lsGet(LS_SELECTED),
  transcripts: {},
  routines: {},
  quotes: {},
  attachments: {},
  computer: null,
  connectionsVersion: 0,
  sseConnected: false,
  detailsOpen: lsGet(LS_DETAILS) !== '0',
  sidebarCollapsed: lsGet(LS_SIDEBAR) === '1',
  modal: null,
  viewerOpen: false,
  viewerMode: 'watch',
  viewerHint: null,

  async checkAuth() {
    try {
      const { user, devLogin, passwordLogin, demoLogin } = await api.me();
      set({ user, devLogin, passwordLogin: !!passwordLogin, demoLogin: !!demoLogin, authChecked: true });
    } catch {
      set({ user: null, authChecked: true });
    }
  },

  async loadSpaces() {
    const { spaces } = await api.spaces().catch((e) => { set({ spacesLoaded: true }); throw e; });
    set({ spaces, spacesLoaded: true });
    const active = get().activeSpace;
    if (active !== 'all' && active !== 'general' && !spaces.some((s) => s.id === active)) get().set({ activeSpace: 'all' });
  },

  async loadBots() {
    get().loadSpaces().catch(console.error);
    const { bots, live } = await api.bots();
    const liveMap: Record<string, LiveState> = {};
    for (const l of live) liveMap[l.botId] = l;
    const sel = get().selectedBotId;
    const selectedBotId = sel && bots.some((b) => b.id === sel) ? sel : (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? null;
    set({ bots, live: liveMap });
    if (selectedBotId !== get().selectedBotId || !get().transcripts[selectedBotId ?? '']) {
      if (selectedBotId) get().selectBot(selectedBotId);
    }
  },

  selectBot(id) {
    set({ selectedBotId: id });
    lsSet(LS_SELECTED, id);
    const t = get().transcripts[id];
    if (!t?.loaded) get().loadRows(id).catch(console.error);
    get().loadRoutines(id).catch(console.error);
    const bot = get().bots.find((b) => b.id === id);
    if (bot?.unread) api.markRead(id).catch(() => {});
  },

  async loadRows(id) {
    const { generation, rows } = await api.rows(id);
    const bySeq: Record<number, Row> = {};
    for (const r of rows) bySeq[r.seq] = r;
    // Merge with anything that streamed in while we were fetching.
    const prev = get().transcripts[id];
    if (prev && prev.generation === generation) {
      for (const r of Object.values(prev.bySeq)) if (!bySeq[r.seq] || bySeq[r.seq].updatedSeq < r.updatedSeq) bySeq[r.seq] = r;
    }
    set((s) => ({ transcripts: { ...s.transcripts, [id]: { generation, bySeq, loaded: true } } }));
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('fixtures')) {
      import('./dev/fixtures').then((m) => m.injectFixtures());
    }
  },

  async loadRoutines(id) {
    const { routines } = await api.routines(id);
    set((s) => ({ routines: { ...s.routines, [id]: routines } }));
  },

  async loadComputer() {
    const { computer } = await api.computer();
    set({ computer });
  },

  upsertRows(botId, generation, rows) {
    set((s) => {
      const prev = s.transcripts[botId];
      if (prev && generation < prev.generation) return {};
      const base: Transcript = !prev || generation > prev.generation ? { generation, bySeq: {}, loaded: prev?.loaded ?? false } : prev;
      const bySeq = { ...base.bySeq };
      for (const r of rows) {
        const cur = bySeq[r.seq];
        if (!cur || r.updatedSeq >= cur.updatedSeq) bySeq[r.seq] = r;
      }
      return { transcripts: { ...s.transcripts, [botId]: { ...base, generation, bySeq } } };
    });
  },

  handleEvent(ev) {
    const s = get();
    switch (ev.type) {
      case 'hello':
      case 'ping':
        return;
      case 'rows':
        s.upsertRows(ev.botId, ev.generation, ev.rows);
        return;
      case 'cleared':
        set((st) => ({ transcripts: { ...st.transcripts, [ev.botId]: { generation: ev.generation, bySeq: {}, loaded: true } } }));
        return;
      case 'live':
        set((st) => ({ live: { ...st.live, [ev.state.botId]: ev.state } }));
        return;
      case 'roster':
        s.loadBots().catch(console.error);
        // Also tells open views (the org chart) that team members or roles changed.
        window.dispatchEvent(new CustomEvent('grokbot:event', { detail: ev }));
        return;
      case 'bot': {
        const exists = s.bots.some((b) => b.id === ev.bot.id);
        // Opening a bot marks it read; keep the open bot at 0 unread.
        if (ev.bot.id === s.selectedBotId && ev.bot.unread > 0 && document.visibilityState === 'visible') api.markRead(ev.bot.id).catch(() => {});
        set((st) => ({ bots: exists ? st.bots.map((b) => (b.id === ev.bot.id ? ev.bot : b)) : [...st.bots, ev.bot] }));
        return;
      }
      case 'computer':
        set({ computer: ev.state });
        return;
      case 'routines':
        if (s.routines[ev.botId] || ev.botId === s.selectedBotId) s.loadRoutines(ev.botId).catch(console.error);
        window.dispatchEvent(new CustomEvent('grokbot:event', { detail: ev })); // the board's Routines list
        return;
      case 'waiting':
      case 'tasks':
      case 'board':
      case 'memories':
      case 'services':
      case 'jobs': // lib/gate.ts
      case 'voice-landed': // a voice call's hand-off ended (voice/call.ts)
        // Picked up by configStore.ts (Tasks view, Library/Tasks tabs, bot settings) and the Services panel.
        window.dispatchEvent(new CustomEvent('grokbot:event', { detail: ev }));
        return;
      case 'connections':
        set((st) => ({ connectionsVersion: st.connectionsVersion + 1 }));
        return;
    }
  },

  setModal(modal) { set({ modal }); },

  set(p) {
    if (p.detailsOpen !== undefined) lsSet(LS_DETAILS, p.detailsOpen ? '1' : '0');
    if (p.sidebarCollapsed !== undefined) lsSet(LS_SIDEBAR, p.sidebarCollapsed ? '1' : '0');
    if (p.activeSpace !== undefined) lsSet(LS_SPACE, p.activeSpace);
    set(p);
  },
}));

/** Rows for a bot, ordered by seq. */
export function sortedRows(t: Transcript | undefined): Row[] {
  if (!t) return [];
  return Object.values(t.bySeq).sort((a, b) => a.seq - b.seq);
}

/** Whether something shows under the current workspace filter. */
export const inSpace = (item: { spaceId?: string | null }, active: string) =>
  active === 'all' || (active === 'general' ? !item.spaceId : item.spaceId === active);

/** The filter in force: once the workspaces are known, a stored id that names none of them shows everything. */
export const shownSpace = (s: { activeSpace: string; spaces: Space[]; spacesLoaded: boolean }) =>
  !s.spacesLoaded || s.activeSpace === 'general' || s.spaces.some((x) => x.id === s.activeSpace) ? s.activeSpace : 'all';

/** The workspace new things go into under the current filter (null = General). */
export const newSpaceId = (active: string) => (active === 'all' || active === 'general' ? null : active);

export const displayName = (b: Pick<Bot, 'name' | 'label'>) => (b.label ? `${b.name} · ${b.label}` : b.name);

export function useSelectedBot(): Bot | undefined {
  return useStore((s) => s.bots.find((b) => b.id === s.selectedBotId));
}
