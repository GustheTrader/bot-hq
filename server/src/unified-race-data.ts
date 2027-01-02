/**
 * Bot-HQ reader for the RaceWise unified card.
 * Disabled unless UNIFIED_RACE_DATA_ENABLED=1. Does not place wagers.
 * The Grok bridge on 127.0.0.1:18797 still carries jobs only; race data uses this client.
 */
export type UnifiedModule = 'bot-hq';

export function unifiedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.UNIFIED_RACE_DATA_ENABLED === '1';
}

export async function readUnifiedCard(date: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch) {
  if (!unifiedEnabled(env)) throw new Error('unified race data is disabled');
  const base = env.UNIFIED_RACE_DATA_URL;
  const key = env.UNIFIED_RACE_DATA_KEY;
  if (!base || !key) throw new Error('UNIFIED_RACE_DATA_URL and UNIFIED_RACE_DATA_KEY are required');
  const res = await fetchImpl(`${base}/unified/v1/card?date=${encodeURIComponent(date)}`, {
    headers: { 'x-unified-key': key, 'x-unified-module': 'bot-hq' },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(typeof body?.error === 'string' ? body.error : `unified card ${res.status}`);
  return body;
}

export async function readUnifiedStatus(date: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch) {
  if (!unifiedEnabled(env)) throw new Error('unified race data is disabled');
  const base = env.UNIFIED_RACE_DATA_URL;
  const key = env.UNIFIED_RACE_DATA_KEY;
  if (!base || !key) throw new Error('UNIFIED_RACE_DATA_URL and UNIFIED_RACE_DATA_KEY are required');
  const res = await fetchImpl(`${base}/unified/v1/status?date=${encodeURIComponent(date)}`, {
    headers: { 'x-unified-key': key, 'x-unified-module': 'bot-hq' },
  });
  return { status: res.status, body: await res.json() };
}

/** Deliver the published card to Bot-HQ agent teams. Quarantined dates return no races. */
export async function deliverUnifiedCardToTeams(date: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch) {
  if (!unifiedEnabled(env)) return { delivered: false, publicationId: null, races: [], reason: 'disabled' };
  const status = await readUnifiedStatus(date, env, fetchImpl);
  if (!status.body?.published) return { delivered: false, publicationId: null, races: [], reason: status.body?.quarantined ? 'quarantined' : 'unpublished' };
  const card = await readUnifiedCard(date, env, fetchImpl);
  return { delivered: true, publicationId: card.publicationId, races: card.races ?? [] };
}

export async function submitUnifiedGrade(date: string, publicationId: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch) {
  if (!unifiedEnabled(env)) throw new Error('unified race data is disabled');
  const base = env.UNIFIED_RACE_DATA_URL!;
  const key = env.UNIFIED_RACE_DATA_KEY!;
  const res = await fetchImpl(`${base}/unified/v1/inbox`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-unified-key': key, 'x-unified-module': 'bot-hq' },
    body: JSON.stringify({ raceDate: date, kind: 'grade', publicationId, payload: { ...payload, paper: true } }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(typeof body?.error === 'string' ? body.error : `unified inbox ${res.status}`);
  return body;
}
