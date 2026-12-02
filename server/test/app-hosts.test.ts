import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `apphosts-test-${process.pid}.db`);
process.env.APP_URL = 'https://hq.example.com';

// Stand-ins for Build-flow and Home Service that record what reached them.
const seen: { app: string; path: string; cookie?: string; actor?: string; key?: string }[] = [];
const upstream = (name: string, headers: Record<string, string> = {}) => http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    seen.push({ app: name, path: req.url ?? '', cookie: req.headers.cookie, actor: req.headers['x-actor'] as string, key: req.headers['x-api-key'] as string });
    res.writeHead(200, { 'content-type': 'text/html', ...headers });
    res.end(`<p>${name}</p>`);
  });
});
const bf = upstream('buildflow', { 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "default-src 'self';frame-ancestors 'self'" });
const hs = upstream('homeservice');
for (const s of [bf, hs]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
after(() => { bf.close(); hs.close(); });
process.env.BUILDFLOW_URL = `http://127.0.0.1:${(bf.address() as AddressInfo).port}`;
process.env.HOMESERVICE_URL = `http://127.0.0.1:${(hs.address() as AddressInfo).port}`;
process.env.BUILDFLOW_API_KEY = 'svc-key';
process.env.BUILDFLOW_ORIGIN = 'https://buildflow.example.com';
process.env.HOMESERVICE_ORIGIN = 'https://homeservice.example.com';

const { db, now } = await import('../src/db.js');
const { createSession, sessionRef } = await import('../src/lib/auth.js');
const { appHosts, appHostFor, appHostForPath, handleAppHost, redirectToAppHost, appCookieValue } = await import('../src/app-hosts.js');
const app = new Hono();
app.use('*', async (c, next) => {
  const own = appHostFor(c.req.header('x-forwarded-host'), c.req.header('host'));
  if (own) return handleAppHost(c, own);
  const moved = appHostForPath(new URL(c.req.url).pathname);
  return moved ? redirectToAppHost(c, moved) : next();
});
app.get('/api/me', (c) => c.text('bot hq'));

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-ah', 'ah@example.com', 'Alex', now());
const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'u-ah'); return c.text('ok'); });
const hqCookie = (await signIn.request('/')).headers.get('set-cookie')!.split(';')[0];
const sess = sessionRef(decodeURIComponent(hqCookie.slice(hqCookie.indexOf('=') + 1)));
const on = (host: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  app.request(`http://${host}${path}`, { ...init, headers: { host, ...(init.headers ?? {}) } });

test('on Bot HQ’s address, a signed-in page request is sent to the app’s origin with a ticket', async () => {
  const r = await on('hq.example.com', '/buildflow/projects/1?tab=log', { headers: { cookie: hqCookie } });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location')!);
  assert.equal(loc.origin, 'https://buildflow.example.com');
  assert.equal(loc.pathname, '/__bothq/enter');
  assert.equal(loc.searchParams.get('next'), '/buildflow/projects/1?tab=log');
  assert.ok(loc.searchParams.get('t'));
});

test('signed out, public paths and the crew app go across without a ticket; writes are refused', async () => {
  for (const [p, want] of [['/buildflow/portal/abc', 'https://buildflow.example.com/buildflow/portal/abc'], ['/field/', 'https://buildflow.example.com/field/'], ['/homeservice/?clientPreview=x', 'https://homeservice.example.com/homeservice/?clientPreview=x']]) {
    const r = await on('hq.example.com', p);
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get('location'), want);
  }
  const before = seen.length;
  assert.equal((await on('hq.example.com', '/buildflow/api/v1/projects', { method: 'POST', body: '{}', headers: { cookie: hqCookie } })).status, 404);
  assert.equal(seen.length, before, 'nothing reached the app from Bot HQ’s address');
});

test('the ticket signs the browser in on the app’s host, once, and the app sees the person but no cookie', async () => {
  const r = await on('hq.example.com', '/buildflow/', { headers: { cookie: hqCookie } });
  const enter = new URL(r.headers.get('location')!);
  const e = await on('buildflow.example.com', `${enter.pathname}${enter.search}`);
  assert.equal(e.status, 302);
  assert.equal(e.headers.get('location'), '/buildflow/');
  const sc = e.headers.get('set-cookie')!;
  assert.match(sc, /^bhq_app=/);
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=None/); assert.match(sc, /Partitioned/);
  const again = await on('buildflow.example.com', `${enter.pathname}${enter.search}`);
  assert.equal(again.headers.get('set-cookie'), null, 'a ticket works once');

  const page = await on('buildflow.example.com', '/buildflow/projects', { headers: { cookie: `${sc.split(';')[0]}; other=1` } });
  assert.equal(page.status, 200);
  const last = seen.at(-1)!;
  assert.equal(last.path, '/projects');
  assert.equal(last.actor, 'Alex <ah@example.com>');
  assert.equal(last.key, 'svc-key');
  assert.equal(last.cookie, undefined, 'no cookie reaches the app');
  assert.equal(page.headers.get('x-frame-options'), null);
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors https:\/\/hq\.example\.com$/);
  assert.doesNotMatch(page.headers.get('content-security-policy')!, /frame-ancestors 'self'/);
});

test('on the app’s host: no cookie, a forged one, or the other app’s one is signed out', async () => {
  const before = seen.length;
  assert.equal((await on('buildflow.example.com', '/buildflow/api/v1/projects')).status, 401);
  const forged = appCookieValue('u-ah', 'buildflow', sess).replace(/\.[^.]+$/, '.AAAA');
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: `bhq_app=${forged}` } })).status, 401);
  const otherApp = appCookieValue('u-ah', 'homeservice', sess);
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: `bhq_app=${otherApp}` } })).status, 401);
  const expired = appCookieValue('u-ah', 'buildflow', sess, -1);
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: `bhq_app=${expired}` } })).status, 401);
  const r = await on('buildflow.example.com', '/buildflow/');
  assert.match(await r.text(), /href="https:\/\/hq\.example\.com\/"/, 'the sign-in-first page links back to Bot HQ');
  assert.equal(seen.length, before);
  // Bot HQ's session cookie is worth nothing on the app's host.
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: hqCookie } })).status, 401);
});

test('an app’s host reaches only that app', async () => {
  const cookie = `bhq_app=${appCookieValue('u-ah', 'homeservice', sess)}`;
  assert.equal((await on('homeservice.example.com', '/homeservice/', { headers: { cookie } })).status, 200);
  assert.equal(seen.at(-1)!.app, 'homeservice');
  assert.equal((await on('homeservice.example.com', '/buildflow/', { headers: { cookie } })).status, 404);
  assert.equal((await on('homeservice.example.com', '/api/me', { headers: { cookie } })).status, 404);
  assert.equal((await on('buildflow.example.com', '/api/me')).status, 404);
  assert.equal((await on('buildflow.example.com', '/')).headers.get('location'), '/buildflow/');
  assert.equal((await on('hq.example.com', '/api/me')).status, 200, 'Bot HQ itself is unchanged');
});

test('next stays on the app: other paths and other hosts fall back to the app’s start page', async () => {
  for (const next of ['https://evil.example/', '//evil.example/', '/api/me', '/homeservice/']) {
    const r = await on('hq.example.com', '/buildflow/', { headers: { cookie: hqCookie } });
    const t = new URL(r.headers.get('location')!).searchParams.get('t')!;
    const e = await on('buildflow.example.com', `/__bothq/enter?t=${t}&next=${encodeURIComponent(next)}`);
    assert.equal(e.headers.get('location'), '/buildflow/', next);
  }
});

test('a ticket is bound to its app: a Build-flow ticket redeemed on Home Service’s host signs nothing in', async () => {
  const r = await on('hq.example.com', '/buildflow/', { headers: { cookie: hqCookie } });
  const t = new URL(r.headers.get('location')!).searchParams.get('t')!;
  const e = await on('homeservice.example.com', `/__bothq/enter?t=${t}&next=${encodeURIComponent('/homeservice/')}`);
  assert.equal(e.status, 302);
  assert.equal(e.headers.get('set-cookie'), null, 'no cookie for the other app');
  assert.equal(e.headers.get('location'), '/homeservice/');
  // ...and it is spent: it no longer works on its own app either.
  const back = await on('buildflow.example.com', `/__bothq/enter?t=${t}`);
  assert.equal(back.headers.get('set-cookie'), null);
});

test('signing out of Bot HQ signs the app’s host out too', async () => {
  const signIn2 = new Hono();
  signIn2.get('/', (c) => { createSession(c, 'u-ah'); return c.text('ok'); });
  const cookie2 = (await signIn2.request('/')).headers.get('set-cookie')!.split(';')[0];
  const r = await on('hq.example.com', '/buildflow/', { headers: { cookie: cookie2 } });
  const enter = new URL(r.headers.get('location')!);
  const app = (await on('buildflow.example.com', `${enter.pathname}${enter.search}`)).headers.get('set-cookie')!.split(';')[0];
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: app } })).status, 200);
  db.prepare('DELETE FROM auth_sessions WHERE token=?').run(decodeURIComponent(cookie2.slice(cookie2.indexOf('=') + 1)));
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: app } })).status, 401, 'the session is gone');
  // A cookie that names no session (or another account's) is refused as well.
  assert.equal((await on('buildflow.example.com', '/buildflow/', { headers: { cookie: `bhq_app=${appCookieValue('u-ah', 'buildflow', 'no-such-session')}` } })).status, 401);
});

test('an origin that cannot work is not used, and the server says why', () => {
  const saved = { b: process.env.BUILDFLOW_ORIGIN, h: process.env.HOMESERVICE_ORIGIN };
  const warn = console.warn; const said: string[] = [];
  console.warn = (...a: unknown[]) => { said.push(a.join(' ')); };
  try {
    const ids = () => appHosts().map((a) => a.id).join(',');
    process.env.BUILDFLOW_ORIGIN = 'buildflow.example.com'; // no scheme
    assert.equal(ids(), 'homeservice');
    process.env.BUILDFLOW_ORIGIN = 'https://buildflow.example.com/app';
    assert.equal(ids(), 'homeservice');
    process.env.BUILDFLOW_ORIGIN = 'https://apps.example.com'; process.env.HOMESERVICE_ORIGIN = 'https://apps.example.com';
    assert.equal(ids(), 'buildflow', 'the second app on the same host is refused');
    process.env.BUILDFLOW_ORIGIN = 'http://buildflow.example.com'; // Bot HQ is https: the frame and its cookie cannot work
    process.env.HOMESERVICE_ORIGIN = saved.h;
    assert.equal(ids(), 'homeservice');
    ids(); ids();
    assert.equal(said.length, 4, 'one warning per bad value, not one per request');
    assert.match(said[0], /BUILDFLOW_ORIGIN=buildflow\.example\.com is not used/);
    assert.match(said[2], /HOMESERVICE_ORIGIN=https:\/\/apps\.example\.com .*Build-flow already has that host/);
    assert.match(said[3], /https/);
  } finally {
    console.warn = warn;
    process.env.BUILDFLOW_ORIGIN = saved.b; process.env.HOMESERVICE_ORIGIN = saved.h;
  }
  assert.equal(appHosts().length, 2);
});
