import { ApiError } from './api';
import { elapsed } from './time';

/**
 * The services Bot HQ supervises (server/src/supervisor.ts, GET /api/services): Build-flow, Home Service, Code Mode
 * and Redis when the server runs them as its children. The computer's owner sees them in HQ activity.
 */

export type ServiceState = 'starting' | 'up' | 'unhealthy' | 'restarting' | 'stopped' | 'down' | 'unknown';

export interface ServiceStatus {
  name: string;
  label: string;
  managed: boolean;
  state: ServiceState;
  pid: number | null;
  since: number;
  startedAt: number | null;
  starts: number;
  restarts: number;
  lastExit: { code: number | null; signal: string | null; at: number } | null;
  lastReason: string | null;
  nextStartAt: number | null;
  health: { kind: 'http' | 'tcp' | 'redis'; target: string; ok: boolean | null; at: number | null; error: string | null; failures: number } | null;
  log: string | null;
}

export interface ServiceEvent { at: number; service: string; label: string; kind: string; detail: string }

export interface ServicesView { enabled: boolean; error: string | null; services: ServiceStatus[]; events: ServiceEvent[]; now?: number }

async function call<T>(method: string, path: string): Promise<T> {
  const res = await fetch(`/api/services${path}`, { method, credentials: 'include' });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

export const servicesApi = {
  list: () => call<ServicesView>('GET', ''),
  restart: (name: string) => call<{ ok: true }>('POST', `/${encodeURIComponent(name)}/restart`),
};

export type Tone = 'ok' | 'busy' | 'bad' | 'off';

export const STATE_LABEL: Record<ServiceState, string> = {
  up: 'Up', starting: 'Starting', unhealthy: 'Unhealthy', restarting: 'Restarting', stopped: 'Stopped', down: 'Down', unknown: 'Checking',
};

export function serviceTone(s: Pick<ServiceStatus, 'state'>): Tone {
  switch (s.state) {
    case 'up': return 'ok';
    case 'starting': case 'restarting': case 'unknown': return 'busy';
    case 'unhealthy': case 'down': return 'bad';
    default: return 'off';
  }
}

/** One line under the name: "Up 3h 4m · 2 restarts · last: killed by SIGKILL" / "Restarting in 4s · exited with code 1". */
export function serviceLine(s: ServiceStatus, now = Date.now()): string {
  const parts: string[] = [];
  if (s.state === 'up' && s.managed && s.startedAt !== null) parts.push(`Up ${elapsed(now - s.startedAt)}`);
  else if (s.state === 'up') parts.push(`Up, ${s.health?.kind === 'redis' ? 'answers PING' : 'answering'}`);
  else if (s.state === 'restarting' && s.nextStartAt) parts.push(s.nextStartAt > now ? `Restarting in ${elapsed(s.nextStartAt - now)}` : 'Restarting now');
  else if (s.state === 'unhealthy' || s.state === 'down') parts.push(`${STATE_LABEL[s.state]}${s.health?.error ? `: ${s.health.error}` : ''}`);
  else parts.push(STATE_LABEL[s.state]);
  if (!s.managed) parts.push('watched only');
  if (s.restarts > 0) parts.push(`${s.restarts} restart${s.restarts === 1 ? '' : 's'}`);
  if (s.lastReason && (s.restarts > 0 || s.state !== 'up')) parts.push(`last: ${s.lastReason}`);
  return parts.join(' · ');
}

/** Summary pill: "All 4 up" / "1 of 4 down". */
export function servicesSummary(list: Pick<ServiceStatus, 'state'>[]): { text: string; tone: Tone } {
  const bad = list.filter((s) => serviceTone(s) === 'bad' || s.state === 'stopped').length;
  const busy = list.filter((s) => serviceTone(s) === 'busy').length;
  if (bad) return { text: `${bad} of ${list.length} down`, tone: 'bad' };
  if (busy) return { text: `${busy} of ${list.length} starting`, tone: 'busy' };
  return { text: list.length === 1 ? 'Up' : `All ${list.length} up`, tone: 'ok' };
}
