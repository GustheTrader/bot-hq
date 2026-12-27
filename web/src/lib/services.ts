import type { ServiceState, ServicesView, ServiceStatus } from '@shared/types';
import { ApiError } from './api';
import { elapsed } from './time';

/**
 * The services Bot HQ supervises (server/src/supervisor.ts, GET /api/services): Build-flow, Home Service, Code Mode
 * and Redis when the server runs them as its children. The computer's owner sees them in GnoesisWork → All work. The types are
 * the server's own (server/src/types.ts), so the two sides cannot drift.
 */

export type { ServiceEvent, ServicesView, ServiceState, ServiceStatus } from '@shared/types';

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

/** The server's clock for a view (uptimes and countdowns come from server timestamps), else the browser's. */
export const viewNow = (v: Pick<ServicesView, 'now'>, local = Date.now()): number => v.now ?? local;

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
  if (busy) {
    // A watched service not checked yet reads "Checking" in its row, so the pill says so too.
    const checking = list.filter((s) => s.state === 'unknown').length;
    const word = checking === busy ? 'checking' : checking ? 'starting or checking' : 'starting';
    return { text: `${busy} of ${list.length} ${word}`, tone: 'busy' };
  }
  return { text: list.length === 1 ? 'Up' : `All ${list.length} up`, tone: 'ok' };
}
