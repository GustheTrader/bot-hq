import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// A data folder of its own, with one real supervised service: a tiny node HTTP server.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'services-routes-'));
const port = await new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const script = path.join(dataDir, 'svc.cjs');
fs.writeFileSync(script, `require('node:http').createServer((q, r) => r.end('ok')).listen(${port}, '127.0.0.1');`);
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test';
process.env.ALLOWED_EMAILS = '';
delete process.env.CONFIG_FILE; delete process.env.GROKBOT_NO_SCHEDULER; delete process.env.HOMESERVICE_URL;
process.env.SERVICES = JSON.stringify([
  { name: 'home', label: 'Home Service', cmd: process.execPath, args: [script], health: { http: `http://127.0.0.1:${port}/`, everyMs: 200 }, exports: { HOMESERVICE_URL: `http://127.0.0.1:${port}` } },
]);

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { findOrCreateUser } = await import('../src/routes.js');
const { createSession } = await import('../src/lib/auth.js');
const { hub } = await import('../src/lib/hub.js');
const { servicesApi, servicesHealth, startServices, supervisor } = await import('../src/routes-services.js');
const { Hono } = await import('hono');

const owner = findOrCreateUser('owner@example.com', 'Owner').id;
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_member', 'member@example.com', 'Member', now());
db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run('usr_member', owner, now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_other', 'other@example.com', 'Other', now());

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookie = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const as = async (id: string, p: string, method = 'GET') => servicesApi.request(p, { method, headers: { cookie: await cookie(id) } });
const until = async (what: string, fn: () => unknown, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
};

after(async () => { await supervisor()?.stop(); });

test('the exports of SERVICES were set when the profile loaded', () => {
  assert.equal(process.env.HOMESERVICE_URL, `http://127.0.0.1:${port}`);
});

test('before the supervisor starts: nothing to show, health has nothing to wait for', async () => {
  const r = await as(owner, '/');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { enabled: false, error: null, services: [], events: [] });
  assert.equal(servicesHealth().status, 200);
});

test('the owner sees the services and can restart one; nobody else can', async () => {
  const events: string[] = [];
  const off = hub.subscribe(owner, (e) => events.push(e.type));
  startServices();
  await until('up', () => supervisor()?.status()[0].state === 'up');
  const r = await as(owner, '/');
  const body = await r.json() as any;
  assert.equal(body.enabled, true);
  assert.deepEqual(body.services.map((s: any) => [s.name, s.label, s.state, s.managed]), [['home', 'Home Service', 'up', true]]);
  assert.equal(body.services[0].log, path.join(dataDir, 'services', 'home.log'));
  assert.ok(body.events.some((e: any) => e.kind === 'up'));
  assert.ok(events.includes('services'), 'HQ activity is told');
  assert.deepEqual(servicesHealth(), { status: 200, body: { ok: true, services: [{ name: 'home', ok: true, state: 'up' }], supervised: true } });

  for (const who of ['usr_member', 'usr_other']) {
    assert.equal((await as(who, '/')).status, 403, `${who} may not look`);
    assert.equal((await as(who, '/home/restart', 'POST')).status, 403, `${who} may not restart`);
  }
  assert.equal((await servicesApi.request('/')).status, 401);
  assert.equal((await as(owner, '/nope/restart', 'POST')).status, 404);

  const pid = supervisor()!.status()[0].pid;
  assert.equal((await as(owner, '/home/restart', 'POST')).status, 200);
  // The answer comes once the old process is stopped, so the panel's reload never shows the old one as still up.
  assert.notEqual(supervisor()!.status()[0].pid, pid, 'the old process is gone when the restart answers');
  await until('restarted', () => { const s = supervisor()!.status()[0]; return s.state === 'up' && s.pid && s.pid !== pid; });
  assert.equal(supervisor()!.status()[0].lastReason, 'restarted by the owner');
  off();
});

test('the public health answer names states only: no error text with paths or another server\'s pid', () => {
  const h = servicesHealth(null, 'Not started: another Bot HQ (pid 4242) is running the services in /srv/secret-data/services.');
  assert.equal(h.status, 503);
  assert.deepEqual(h.body, { ok: false, supervised: false, services: [] });
  assert.doesNotMatch(JSON.stringify(h.body), /4242|secret-data/);
});
