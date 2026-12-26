import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `la-test-${process.pid}.db`);

const seen: { path: string; method: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    seen.push({ path: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json', 'content-security-policy': "connect-src 'self'", 'set-cookie': 'x=1' });
    res.end('{"ok":true}');
  });
});
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
after(() => upstream.close());
process.env.LOSTASSETS_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
process.env.LOSTASSETS_KEY = 'the-app-key';
process.env.LOSTASSETS_ALLOWED_EMAILS = ' Helper@Example.com ';

const { db, now } = await import('../src/db.js');
const { createSession } = await import('../src/lib/auth.js');
const { proxyLostassets, lostassetsAccess } = await import('../src/lostassets.js');
const app = new Hono();
app.get('/api/lostassets/access', lostassetsAccess);
app.all('/lostassets/*', (c) => proxyLostassets(c));

const cookieFor = async (id: string, email: string) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, id, now());
  const s = new Hono();
  s.get('/', (c) => { createSession(c, id); return c.text('ok'); });
  return (await s.request('/')).headers.get('set-cookie')!.split(';')[0];
};
const owner = await cookieFor('u-owner', 'owner@example.com');
const helper = await cookieFor('u-helper', 'helper@example.com');
const other = await cookieFor('u-other', 'other@example.com');
const member = await cookieFor('u-member', 'member@example.com');
db.pragma('foreign_keys = OFF');
db.prepare("INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES ('b1','u-owner','Main','primary',?,?)").run(now(), now());
db.prepare("INSERT INTO workspace_members(user_id,workspace_id,added_at) VALUES ('u-member','u-owner',?)").run(now());

const ALL = ['/lostassets/', '/lostassets/assets/index.js', '/lostassets/api/summary'];

test('signed out, and signed in without permission: nothing reaches the app', async () => {
  for (const [cookie, status] of [[undefined, 401], [other, 403], [member, 403]] as const) {
    for (const p of ALL) assert.equal((await app.request(p, { headers: cookie ? { cookie } : {} })).status, status, p);
    assert.equal((await app.request('/lostassets/api/records', { method: 'POST', body: '{}', headers: cookie ? { cookie } : {} })).status, status);
  }
  assert.equal(seen.length, 0);
});

test('the owner and allowed accounts get in; the key is added, Bot HQ’s cookie is not', async () => {
  for (const cookie of [owner, helper]) {
    const r = await app.request('/lostassets/api/records', { method: 'POST', body: '{"by":"value"}', headers: { cookie, 'x-lostassets-key': 'forged', 'x-lostassets-role': 'runner', 'X-LostAssets-User': 'Somebody%20Else', authorization: 'x' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('set-cookie'), null);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('content-security-policy'), "connect-src 'self'");
    const got = seen.at(-1)!;
    assert.deepEqual([got.path, got.method, got.body], ['/api/records', 'POST', '{"by":"value"}']);
    assert.equal(got.headers['x-lostassets-key'], 'the-app-key');
    assert.equal(got.headers['x-lostassets-role'], undefined, 'a browser can’t pose as the research runner');
    assert.equal(got.headers['x-lostassets-user'], cookie === owner ? 'u-owner' : 'u-helper');
    assert.equal(got.headers.cookie, undefined);
    assert.equal(got.headers.authorization, undefined);
  }
});

test('odd paths are refused', async () => {
  const before = seen.length;
  for (const p of ['/lostassets/%2e%2e/x', '/lostassets/a%2fb', '/lostassets/a%5cb']) assert.equal((await app.request(p, { headers: { cookie: owner } })).status, 404, p);
  assert.equal(seen.length, before);
});

test('the sidebar asks who may see it; off without LOSTASSETS_URL', async () => {
  const allowed = async (cookie?: string) => ((await (await app.request('/api/lostassets/access', { headers: cookie ? { cookie } : {} })).json()) as { allowed: boolean }).allowed;
  assert.deepEqual([await allowed(owner), await allowed(helper), await allowed(member), await allowed(other), await allowed()], [true, true, false, false, false]);
  const url = process.env.LOSTASSETS_URL;
  process.env.LOSTASSETS_URL = '';
  assert.equal(await allowed(owner), false);
  assert.equal((await app.request('/lostassets/', { headers: { cookie: owner } })).status, 404);
  process.env.LOSTASSETS_URL = url;
});
