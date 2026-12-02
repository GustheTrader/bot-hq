import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serviceLine, servicesApi, servicesSummary, serviceTone, viewNow, type ServiceStatus } from '../src/lib/services';

const base: ServiceStatus = {
  name: 'buildflow', label: 'Build-flow', managed: true, state: 'up', pid: 10, since: 0, startedAt: 0, starts: 1, restarts: 0,
  lastExit: null, lastReason: null, nextStartAt: null, health: { kind: 'http', target: 'http://127.0.0.1:3320/', ok: true, at: 0, error: null, failures: 0 }, log: null,
};
const H = 3_600_000;

test('a service in one line: uptime, restarts and why it last restarted', () => {
  assert.equal(serviceLine(base, 2 * H + 5 * 60_000), 'Up 2h 5m');
  assert.equal(serviceLine({ ...base, restarts: 2, starts: 3, lastReason: 'killed by SIGKILL', startedAt: H }, H + 12_000), 'Up 12s · 2 restarts · last: killed by SIGKILL');
  assert.equal(serviceLine({ ...base, state: 'restarting', pid: null, restarts: 1, lastReason: 'exited with code 1', nextStartAt: 4000 }, 0), 'Restarting in 4s · 1 restart · last: exited with code 1');
  assert.equal(serviceLine({ ...base, state: 'unhealthy', health: { ...base.health!, ok: false, error: 'HTTP 500' } }, 0), 'Unhealthy: HTTP 500');
  const redis: ServiceStatus = { ...base, name: 'redis', label: 'Redis', managed: false, pid: null, startedAt: null, health: { ...base.health!, kind: 'redis', target: 'redis:6379' } };
  assert.equal(serviceLine(redis, 0), 'Up, answers PING · watched only');
  assert.equal(serviceLine({ ...redis, state: 'down', health: { ...redis.health!, ok: false, error: 'ECONNREFUSED' } }, 0), 'Down: ECONNREFUSED · watched only');
});

test('tones and the summary pill', () => {
  assert.deepEqual((['up', 'starting', 'restarting', 'unknown', 'unhealthy', 'down', 'stopped'] as const).map((state) => serviceTone({ state })), ['ok', 'busy', 'busy', 'busy', 'bad', 'bad', 'off']);
  assert.deepEqual(servicesSummary([{ state: 'up' }, { state: 'up' }]), { text: 'All 2 up', tone: 'ok' });
  assert.deepEqual(servicesSummary([{ state: 'up' }]), { text: 'Up', tone: 'ok' });
  assert.deepEqual(servicesSummary([{ state: 'up' }, { state: 'restarting' }]), { text: '1 of 2 starting', tone: 'busy' });
  assert.deepEqual(servicesSummary([{ state: 'down' }, { state: 'restarting' }, { state: 'up' }]), { text: '1 of 3 down', tone: 'bad' });
  // A watched service not checked yet reads "Checking" in its row: the pill does not call it starting.
  assert.deepEqual(servicesSummary([{ state: 'up' }, { state: 'unknown' }]), { text: '1 of 2 checking', tone: 'busy' });
  assert.deepEqual(servicesSummary([{ state: 'starting' }, { state: 'unknown' }, { state: 'up' }]), { text: '2 of 3 starting or checking', tone: 'busy' });
});

test('uptimes and countdowns use the server\'s clock when it sends one, so a skewed browser clock does not show', () => {
  assert.equal(viewNow({ now: 1_000 }, 99_999), 1_000);
  assert.equal(viewNow({}, 99_999), 99_999);
  assert.equal(serviceLine({ ...base, startedAt: 10_000 }, viewNow({ now: 70_000 }, 10_000)), 'Up 1m');
});

test('the panel reads /api/services and restarts by name; a refusal comes back as an ApiError with its status', async () => {
  const real = globalThis.fetch;
  const calls: [string, string][] = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string }) => {
    calls.push([String(url), init?.method ?? 'GET']);
    if (String(url).endsWith('/restart')) return new Response(JSON.stringify({ error: 'Only the owner of the Bots’ computer restarts its services.' }), { status: 403 });
    return new Response(JSON.stringify({ enabled: false, error: null, services: [], events: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    assert.equal((await servicesApi.list()).enabled, false);
    await assert.rejects(servicesApi.restart('code mode'), (e: any) => e.status === 403 && /Only the owner/.test(e.message));
    assert.deepEqual(calls, [['/api/services', 'GET'], ['/api/services/code%20mode/restart', 'POST']]);
  } finally { globalThis.fetch = real; }
});
