import { create } from 'zustand';
import { ApiError } from './api';

/** A bot's job as the gate sees it (server/src/job-gate.ts): a turn in a chat, or a long job of the durable worker. */
export interface GateJob {
  id: string; botId: string; kind: 'turn' | 'durable'; source: 'user' | 'grok' | 'routine' | 'bot' | 'system' | 'durable'; title: string;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'stopped'; paused: boolean; reason: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null;
}
export interface GateApproval { id: string; botId: string; jobId: string | null; tool: string; title: string; detail: string; createdAt: number }
export interface GateState {
  open: GateJob[]; recent: GateJob[]; approvals: GateApproval[];
  /** A deploy that waits for memory. */
  deploy: { detail: string; at: string } | null;
  /** Only the workspace's owner may allow commands on their computer. */
  mayAllow: boolean;
}

async function req<T>(method: string, path = ''): Promise<T> {
  const res = await fetch(`/api/gate${path}`, { method, credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
  return res.json() as Promise<T>;
}

export type GateAction = 'pause' | 'resume' | 'stop';

/** Questions in `next` that were not there before; none on the first look, or a reload would announce old ones again. */
export const newQuestions = (before: GateApproval[] | null, next: GateApproval[]) => (before ? next.filter((a) => !before.some((b) => b.id === a.id)) : []);
/** Whether “always” on this question means the rest of its job (the gate's own questions) rather than every time. */
export const isGateTool = (tool: string) => tool.startsWith('gate:');

export const useGate = create<{ state: GateState | null; error: string | null; load(): Promise<void>; act(id: string, a: GateAction): Promise<void> }>((set, get) => ({
  state: null,
  error: null,
  async load() {
    try {
      const next = await req<GateState>('GET');
      announce(newQuestions(get().state?.approvals ?? null, next.approvals));
      set({ state: next, error: null });
    } catch (e) { set({ error: (e as Error).message || 'Something went wrong.' }); }
  },
  async act(id, a) {
    await req('POST', `/jobs/${encodeURIComponent(id)}/${a}`);
    await get().load();
  },
}));

/** A browser notification, when the person turned them on and is looking at something else. */
function announce(asked: GateApproval[]) {
  if (!asked.length || typeof Notification === 'undefined' || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
  const n = new Notification('A bot needs your yes', { body: asked.length > 1 ? `${asked.length} steps are waiting` : asked[0].title, tag: 'bothq-gate' });
  n.onclick = () => { window.focus(); n.close(); };
}

/** Keeps the state fresh while the app is open. Returns how to stop. */
export function watchGate(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Many jobs can change within a second: one request covers them.
  const soon = () => { timer ??= setTimeout(() => { timer = null; void useGate.getState().load(); }, 400); };
  const onEvent = (e: Event) => { if ((e as CustomEvent<{ type: string }>).detail?.type === 'jobs') soon(); };
  window.addEventListener('grokbot:event', onEvent);
  window.addEventListener('focus', soon); // and after a lost connection
  void useGate.getState().load();
  return () => { window.removeEventListener('grokbot:event', onEvent); window.removeEventListener('focus', soon); if (timer) clearTimeout(timer); };
}
