import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `hs-test-${process.pid}.db`);

// A stand-in for the Sierra Home Pros app that records what reached it.
const seen: { path: string; cookie?: string; auth?: string }[] = [];
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    seen.push({ path: req.url ?? '', cookie: req.headers.cookie, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'x=1' });
    res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
after(() => upstream.close());
process.env.HOMESERVICE_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

const { db, now } = await import('../src/db.js');
const { createSession } = await import('../src/lib/auth.js');
const { proxyHomeservice } = await import('../src/homeservice.js');
const app = new Hono();
app.all('/homeservice/*', (c) => proxyHomeservice(c));

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-hs', 'hs@example.com', 'Pat', now());
const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'u-hs'); return c.text('ok'); });
const cookie = (await signIn.request('/')).headers.get('set-cookie')!.split(';')[0];

test('signed out: the app and its API stay closed', async () => {
  const before = seen.length;
  for (const p of ['/homeservice/', '/homeservice/api/crm/overview', '/homeservice/api/client-preview/links']) {
    const r = await app.request(p);
    assert.equal(r.status, 401, p);
    assert.equal(r.headers.get('location'), null);
  }
  const post = await app.request('/homeservice/api/crm/contacts', { method: 'POST', body: '{}' });
  assert.equal(post.status, 401);
  assert.equal(seen.length, before, 'nothing reached the app');
});

test('a homeowner preview link, its assets and its read-only view are public', async () => {
  for (const p of ['/homeservice/?clientPreview=abc123', '/homeservice/assets/index-x.js', '/homeservice/api/client-preview/view/abc123']) {
    const r = await app.request(p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('set-cookie'), null, 'the app’s cookies are not passed on');
  }
  assert.equal(seen.at(-1)!.path, '/api/client-preview/view/abc123');
  assert.equal((await app.request('/homeservice/api/crm/overview?clientPreview=abc123')).status, 401, 'the preview flag opens only the page');
  const before = seen.length;
  for (const [p, method] of [['/homeservice/api/client-preview/view/abc123', 'POST'], ['/homeservice/assets/x.js', 'PUT'], ['/homeservice/?clientPreview=abc', 'POST']]) {
    assert.equal((await app.request(p, { method, body: '{}' })).status, 401, `${method} ${p}`);
  }
  assert.equal(seen.length, before, 'public paths are read-only');
});

test('signed in: requests pass through without Bot HQ’s cookie', async () => {
  const r = await app.request('/homeservice/api/crm/overview', { headers: { cookie, authorization: 'Bearer x' } });
  assert.equal(r.status, 200);
  assert.deepEqual(seen.at(-1), { path: '/api/crm/overview', cookie: undefined, auth: undefined });
});

test('a public prefix cannot be used to reach the API signed out', async () => {
  const before = seen.length;
  for (const p of ['/homeservice/assets/../api/crm/overview', '/homeservice/assets/%2e%2e/api/crm/overview', '/homeservice/assets%2f..%2fapi/crm/overview',
    '/homeservice/api/client-preview/view/abc/../../crm/overview', '/homeservice/api/client-preview/view/..%2f..%2fcrm']) {
    const r = await app.request(p);
    assert.ok(r.status === 401 || r.status === 404, `${p} → ${r.status}`);
  }
  assert.equal(seen.length, before, 'nothing reached the app');
});
