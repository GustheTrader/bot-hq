import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `code-apps-test-${process.pid}.db`);

// A stand-in tool: records what reached it, answers pages and echoes WebSocket messages.
const seen: { url: string; cookie?: string; origin?: string; host?: string }[] = [];
const tool = http.createServer((req, res) => {
  if (req.url === '/api/auth/session') {
    // T3's own check: a session is good only if T3 knows it.
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ authenticated: (req.headers.cookie ?? '').split(/;\s*/).includes('t3_session_3090_ab=good') }));
  }
  seen.push({ url: req.url ?? '', cookie: req.headers.cookie, origin: req.headers.origin, host: req.headers.host });
  res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'set-cookie': 'tool_session=abc; Path=/' });
  res.end('<p>tool</p>');
});
const wss = new WebSocketServer({ server: tool });
wss.on('connection', (ws, req) => { seen.push({ url: `ws:${req.url}`, cookie: req.headers.cookie, origin: req.headers.origin, host: req.headers.host }); ws.on('message', (m) => ws.send(`echo:${m}`)); });
await new Promise<void>((r) => tool.listen(0, '127.0.0.1', r));
const closers: (() => void)[] = [() => wss.close(), () => tool.close()];
after(() => { for (const close of closers) close(); });
const port = (tool.address() as AddressInfo).port;
process.env.CODE_DOMAIN = 'code.test';
// The owner-only tests below expect no extra accounts, whatever the shell running them exports.
const inheritedAllowed = process.env.CODE_ALLOWED_EMAILS;
delete process.env.CODE_ALLOWED_EMAILS;
after(() => { if (inheritedAllowed === undefined) delete process.env.CODE_ALLOWED_EMAILS; else process.env.CODE_ALLOWED_EMAILS = inheritedAllowed; });
// Hosts without a prefix are expected below, whatever the shell exports; restored when the file is done.
const inheritedPrefix = process.env.CODE_HOST_PREFIX;
delete process.env.CODE_HOST_PREFIX;
after(() => { if (inheritedPrefix === undefined) delete process.env.CODE_HOST_PREFIX; else process.env.CODE_HOST_PREFIX = inheritedPrefix; });
process.env.CODE_APPS = `t3=http://127.0.0.1:${port},opencode=http://127.0.0.1:${port},herdr=http://10.0.0.5:7681`;

const { db, now } = await import('../src/db.js');
const { createSession } = await import('../src/lib/auth.js');
const C = await import('../src/code-apps.js');

// The owner (has the primary bot) and a workspace member working in the owner's workspace.
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-owner', 'o@example.com', 'Owner', now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-member', 'm@example.com', 'Member', now());
db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run('u-member', 'u-owner', now());
db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  .run('bot-o', 'u-owner', 'Thoth', '', '', '', 'blob', 'blue', 'personal', 1, now(), now());
db.prepare("UPDATE bots SET engine='primary' WHERE id='bot-o'").run();

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const session: Record<string, string> = {};
for (const id of ['u-owner', 'u-member']) session[id] = (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];

// The app as index.ts wires it: tool hosts first, then the Code API.
const app = new Hono();
app.use('*', async (c, next) => { const t = C.appForHost(c.req.header('x-forwarded-host'), c.req.header('host')); return t ? C.handleCodeApp(c, t) : next(); });
app.route('/api/code', C.codeApi);
app.get('/api/health', (c) => c.json({ ok: true }));
const onHost = (host: string, path: string, init: RequestInit = {}) => app.request(`http://${host}${path}`, { ...init, headers: { host, ...(init.headers as any) } });

test('only loopback targets count, and only under the configured domain', () => {
  assert.deepEqual(C.codeApps().map((a) => a.id), ['t3', 'opencode'], 'a non-loopback target is ignored');
  assert.equal(C.appForHost(null, 't3.code.test')?.id, 't3');
  assert.equal(C.appForHost('opencode.code.test', 'internal:8797')?.id, 'opencode', 'the forwarded host wins');
  assert.equal(C.appForHost(null, 't3.code.test.evil.com'), null);
  assert.equal(C.appForHost(null, 'herdr.code.test'), null, 'not configured');
  assert.equal(C.frameable("default-src 'self'; frame-ancestors 'none'; img-src *"), "default-src 'self'; img-src *");
});

test('CODE_HOST_PREFIX puts a prefix before each tool name, for a domain several computers share', () => {
  try {
    process.env.CODE_HOST_PREFIX = 'vv-';
    assert.equal(C.appForHost(null, 'vv-t3.code.test')?.id, 't3');
    assert.equal(C.appForHost('vv-opencode.code.test', 'internal:8797')?.id, 'opencode');
    assert.equal(C.appForHost(null, 't3.code.test'), null, 'without the prefix: another computer’s');
    assert.equal(C.appForHost(null, 'xx-t3.code.test'), null);
    assert.equal(C.appUrl(C.codeApps()[0]), 'https://vv-t3.code.test/');
    // Not valid: no host matches, not the bare names (another computer's on a shared domain).
    for (const bad of ['.*', 'VV_']) {
      process.env.CODE_HOST_PREFIX = bad;
      assert.equal(C.codeHostPrefix(), null, bad);
      assert.equal(C.appForHost(null, 't3.code.test'), null, bad);
      assert.equal(C.appForHost(null, 'vv-t3.code.test'), null, bad);
    }
  } finally {
    delete process.env.CODE_HOST_PREFIX;
  }
});

test('the Code API lists tools for the owner only and mints passes only for them', async () => {
  const owner = await (await app.request('/api/code/apps', { headers: { cookie: session['u-owner'] } })).json() as any;
  assert.equal(owner.owner, true);
  assert.deepEqual(owner.apps.map((a: any) => [a.id, a.url, a.running]), [['t3', 'https://t3.code.test/', true], ['opencode', 'https://opencode.code.test/', true]]);
  const member = await (await app.request('/api/code/apps', { headers: { cookie: session['u-member'] } })).json() as any;
  assert.equal(member.owner, false);
  assert.deepEqual(member.apps, []);
  assert.equal((await app.request('/api/code/apps/t3/enter', { method: 'POST', headers: { cookie: session['u-member'] } })).status, 403);
  assert.equal((await app.request('/api/code/apps/t3/enter', { method: 'POST' })).status, 401);
  assert.equal((await app.request('/api/code/apps/herdr/enter', { method: 'POST', headers: { cookie: session['u-owner'] } })).status, 404);
});

/** A fresh pass link for a tool, not yet used. */
async function mint(id: 't3' | 'opencode') {
  const { url } = await (await app.request(`/api/code/apps/${id}/enter?next=/projects`, { method: 'POST', headers: { cookie: session['u-owner'] } })).json() as any;
  return new URL(url);
}
/** A pass link, used once from a browser with `cookie` (none by default). */
async function enter(id: 't3' | 'opencode', cookie?: string) {
  const u = await mint(id);
  return { url: u, res: await onHost(u.host, u.pathname + u.search, cookie ? { headers: { cookie } } : {}) };
}

test('a tool host is closed without a pass, and Bot HQ’s own cookie does not open it', async () => {
  const before = seen.length;
  assert.equal((await onHost('t3.code.test', '/')).status, 401);
  assert.equal((await onHost('t3.code.test', '/api/x', { headers: { cookie: session['u-owner'] } })).status, 401);
  assert.equal((await onHost('t3.code.test', '/', { headers: { 'x-forwarded-host': 'opencode.code.test' } })).status, 401);
  assert.equal(seen.length, before, 'nothing reached the tool');
});

C.setT3PairerForTests(async () => '/pair#token=one-time');

test('opening T3 in a browser not yet paired goes through T3’s pairing link; a paired one goes straight in', async () => {
  const fresh = await enter('t3');
  assert.equal(fresh.res.headers.get('location'), '/pair#token=one-time');
  const paired = await enter('t3', 't3_session_3090_ab=good');
  assert.equal(paired.res.headers.get('location'), '/projects');
  const stale = await enter('t3', 't3_session_3090_ab=revoked');
  assert.equal(stale.res.headers.get('location'), '/pair#token=one-time', 'a session T3 no longer accepts is paired again');
  const other = await enter('opencode');
  assert.equal(other.res.headers.get('location'), '/projects', 'only T3 pairs');
  assert.equal(C.partitionCookie('s=1; Path=/; SameSite=Lax; HttpOnly'), 's=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned');
});

test('a pass signs in once, for one tool, and the tool sees only its own cookies', async () => {
  const { url, res } = await enter('t3', 't3_session_3090_ab=good');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/projects');
  const setCookie = res.headers.get('set-cookie')!;
  assert.match(setCookie, /^bhq_code=[^;]+; Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=None; Partitioned$/);
  const cookie = setCookie.split(';')[0];
  assert.equal((await onHost(url.host, url.pathname + url.search)).status, 401, 'the same pass twice is refused');

  const page = await onHost('t3.code.test', '/projects?x=1', { headers: { cookie: `${cookie}; tool_session=abc`, origin: 'https://t3.code.test' } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), '<p>tool</p>');
  assert.equal(page.headers.get('x-frame-options'), null, 'Bot HQ may frame it');
  assert.equal(page.headers.get('content-security-policy'), "default-src 'self'");
  assert.equal(page.headers.get('set-cookie'), 'tool_session=abc; Path=/; Secure; SameSite=None; Partitioned', 'the tool keeps its own cookies, usable inside the frame');
  const got = seen.at(-1)!;
  assert.equal(got.url, '/projects?x=1');
  assert.equal(got.cookie, 'tool_session=abc', 'Bot HQ’s pass never reaches the tool');
  assert.equal(got.origin, `http://127.0.0.1:${port}`);
  assert.equal((await onHost('opencode.code.test', '/', { headers: { cookie } })).status, 401, 'a t3 pass does not open OpenCode');

  const odd = await onHost('t3.code.test', '//evil.example/steal?x=1', { headers: { cookie } });
  assert.equal(odd.status, 200);
  assert.equal(seen.at(-1)!.url, '//evil.example/steal?x=1', 'a //host path still goes to the tool on loopback');
  assert.equal(C.upstreamUrl(C.codeApps()[0], '//evil.example/x', '?a=1').href, `http://127.0.0.1:${port}//evil.example/x?a=1`);
});

test('a pass stops working when its holder no longer owns the computer', async () => {
  const { res } = await enter('opencode');
  const cookie = res.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await onHost('opencode.code.test', '/', { headers: { cookie } })).status, 200);
  db.prepare("UPDATE bots SET engine='hermes' WHERE id='bot-o'").run();
  try { assert.equal((await onHost('opencode.code.test', '/', { headers: { cookie } })).status, 401); }
  finally { db.prepare("UPDATE bots SET engine='primary' WHERE id='bot-o'").run(); }
});

test('WebSockets pass through with the pass, and are refused without it', async () => {
  const { serve } = await import('@hono/node-server');
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as unknown as http.Server;
  C.attachCodeSockets(server);
  // The screen relay is attached too, as in index.ts: it must leave a Code tool's sockets alone, even on its own path.
  const { attachVncRelay } = await import('../src/vnc.js');
  attachVncRelay(server);
  // The server may already be listening: the import above yields, and 'listening' fires only once. Waiting on the
  // event alone hung this file forever whenever the import was slower than the bind.
  if (!server.listening) await new Promise<void>((r) => server.once('listening', () => r()));
  closers.unshift(() => server.close());
  const hq = (server.address() as AddressInfo).port;
  const { res } = await enter('t3');
  const cookie = res.headers.get('set-cookie')!.split(';')[0];

  const ws = new WebSocket(`ws://127.0.0.1:${hq}/ws`, { headers: { host: 't3.code.test', cookie: `${cookie}; tool_session=abc`, origin: 'https://t3.code.test' } });
  const reply = await new Promise<string>((resolve, reject) => {
    ws.on('open', () => ws.send('hi'));
    ws.on('message', (m) => resolve(String(m)));
    ws.on('error', reject);
  });
  ws.close();
  assert.equal(reply, 'echo:hi');

  const screenPath = new WebSocket(`ws://127.0.0.1:${hq}/api/bots/bot-o/screen`, { headers: { host: 't3.code.test', cookie } });
  const viaTool = await new Promise<string>((resolve, reject) => {
    screenPath.on('open', () => screenPath.send('ping'));
    screenPath.on('message', (m) => resolve(String(m)));
    screenPath.on('error', reject);
  });
  screenPath.close();
  assert.equal(viaTool, 'echo:ping', 'the screen relay did not take a Code tool socket');
  const got = seen.filter((s) => s.url === 'ws:/ws').at(-1)!;
  assert.equal(got.cookie, 'tool_session=abc');
  assert.equal(got.origin, `http://127.0.0.1:${port}`);
  assert.equal(got.host, `127.0.0.1:${port}`);

  const refused = new WebSocket(`ws://127.0.0.1:${hq}/ws`, { headers: { host: 't3.code.test' } });
  const status = await new Promise<number>((resolve) => {
    refused.on('unexpected-response', (_req, r) => resolve(r.statusCode ?? 0));
    refused.on('open', () => resolve(101));
    refused.on('error', () => resolve(-1));
  });
  assert.equal(status, 401);
});

test('Cloudroom is one of the default tools, on its loopback port', () => {
  const saved = process.env.CODE_APPS;
  delete process.env.CODE_APPS;
  try {
    const cr = C.codeApps().find((a) => a.id === 'cloudroom');
    assert.deepEqual(cr && [cr.name, cr.target.href], ['Cloudroom', 'http://127.0.0.1:9850/']);
    assert.equal(C.appForHost(null, 'cloudroom.code.test')?.id, 'cloudroom');
  } finally {
    process.env.CODE_APPS = saved;
  }
});

test('CODE_ALLOWED_EMAILS lets named accounts in as themselves; off the list, their pass stops working', async () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-outside', 'Out@Example.com', 'Outside', now());
  const outside = (await signIn.request('/u-outside')).headers.get('set-cookie')!.split(';')[0];
  const apps = async (cookie: string) => (await (await app.request('/api/code/apps', { headers: { cookie } })).json()) as any;
  const saved = process.env.CODE_ALLOWED_EMAILS;
  delete process.env.CODE_ALLOWED_EMAILS;

  assert.equal((await apps(outside)).owner, false, 'an empty list: the owner only');
  assert.equal((await app.request('/api/code/apps/t3/enter', { method: 'POST', headers: { cookie: outside } })).status, 403);

  process.env.CODE_ALLOWED_EMAILS = ' OUT@example.com , m@example.com ';
  try {
    assert.equal((await apps(outside)).owner, true, 'emails match whatever their case and spacing');
    const member = await apps(session['u-member']);
    assert.equal(member.owner, true, 'a listed team member');
    assert.deepEqual(member.apps.map((a: any) => a.id), ['t3', 'opencode']);

    const { url } = (await (await app.request('/api/code/apps/opencode/enter', { method: 'POST', headers: { cookie: session['u-member'] } })).json()) as any;
    const u = new URL(url);
    const entered = await onHost(u.host, u.pathname + u.search);
    assert.equal(entered.status, 302);
    const pass = entered.headers.get('set-cookie')!.split(';')[0];
    const body = JSON.parse(Buffer.from(pass.split('=')[1].split('.')[0], 'base64url').toString('utf8'));
    assert.equal(body.u, 'u-member', 'the pass names the member, never the owner whose workspace they act in');
    assert.equal((await onHost('opencode.code.test', '/', { headers: { cookie: pass } })).status, 200);

    process.env.CODE_ALLOWED_EMAILS = 'out@example.com';
    assert.equal((await onHost('opencode.code.test', '/', { headers: { cookie: pass } })).status, 401, 'taken off the list: shut out at once');
    assert.equal((await apps(session['u-member'])).owner, false);
  } finally {
    if (saved === undefined) delete process.env.CODE_ALLOWED_EMAILS; else process.env.CODE_ALLOWED_EMAILS = saved;
  }
});

test('Pi Roam signs in with its own owner link, and only a link to this machine counts', async () => {
  const app = { id: 'roam' as const, name: 'Pi Roam', target: new URL('http://127.0.0.1:8799') };
  assert.equal(C.roamLinkPath('Open:\n  http://127.0.0.1:8799/_pi-roam/x#token=abc\n', app), '/_pi-roam/x#token=abc');
  for (const no of ['http://evil.test:8799/x#t', 'http://127.0.0.1:9999/x#t', 'https://pi.example/x#t', 'http://127.0.0.1:8799/', 'http://127.0.0.1:8799//evil.test/#t', 'nothing here']) assert.equal(C.roamLinkPath(no, app), null, no);
});

test('CODE_LOCAL opens tools at their localhost address, for the owner, only while Bot HQ listens on loopback', async () => {
  const saved = { d: process.env.CODE_DOMAIN, a: process.env.CODE_APPS, h: process.env.HOST };
  try {
    process.env.CODE_APPS = `roam=http://127.0.0.1:${port}`;
    process.env.CODE_LOCAL = '1';
    process.env.HOST = '127.0.0.1';
    assert.deepEqual([C.codeLocal(), C.codeApps().length], [false, 0], 'a domain wins, and Roam is never proxied');
    delete process.env.CODE_DOMAIN;
    C.setRoamPairerForTests(async () => '/_pi-roam/x#token=abc');
    const a = new Hono();
    a.get('/in/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
    a.route('/api/code', C.codeApi);
    const enter = async (id: string) => a.request('/api/code/apps/roam/enter', { method: 'POST', headers: { cookie: (await a.request(`/in/${id}`)).headers.get('set-cookie')!.split(';')[0] } });
    const ok = await enter('u-owner');
    assert.deepEqual(await ok.json(), { url: `http://127.0.0.1:${port}/_pi-roam/x#token=abc` });
    process.env.CODE_APPS = '';
    assert.equal(C.codeApps().find((x) => x.id === 'roam')?.target.href, 'http://127.0.0.1:8799/', 'a default on a laptop');
    process.env.CODE_APPS = `roam=http://127.0.0.1:${port}`;
    db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-local-other', 'lo@example.com', 'Other', now());
    assert.equal((await enter('u-local-other')).status, 403);
    for (const h of ['0.0.0.0', '']) { process.env.HOST = h; assert.deepEqual([C.codeLocal(), C.codeApps().length], [false, 0], `HOST=${h}`); }
  } finally {
    delete process.env.CODE_LOCAL;
    process.env.CODE_DOMAIN = saved.d; process.env.CODE_APPS = saved.a;
    if (saved.h === undefined) delete process.env.HOST; else process.env.HOST = saved.h;
  }
});

test('RaceWise and QS.terminal are set up by default, each at its own host, for the owner only', async () => {
  const before = process.env.CODE_APPS;
  try {
    delete process.env.CODE_APPS;
    assert.equal(C.appForHost(null, 'racewise.code.test')?.target.port, '3430');
    assert.equal(C.appForHost(null, 'qs.code.test')?.target.port, '8010');
    process.env.CODE_APPS = `racewise=http://127.0.0.1:${port},qs=http://127.0.0.1:${port}`;
    for (const id of ['racewise', 'qs']) {
      const pass = await app.request(`/api/code/apps/${id}/enter`, { method: 'POST', headers: { cookie: session['u-owner'] } });
      assert.equal(pass.status, 200);
      const url = new URL(((await pass.json()) as any).url);
      assert.equal(url.host, `${id}.code.test`);
      const entered = await onHost(url.host, url.pathname + url.search);
      assert.equal(entered.status, 302);
      const page = await onHost(url.host, '/', { headers: { cookie: entered.headers.get('set-cookie')!.split(';')[0] } });
      assert.equal(page.status, 200, 'the owner reaches the app');
    }
    assert.equal((await app.request('/api/code/apps/qs/enter', { method: 'POST', headers: { cookie: session['u-member'] } })).status, 403);
    const count = seen.length;
    assert.equal((await onHost('qs.code.test', '/api/order', { method: 'POST' })).status, 401);
    assert.equal(seen.length, count, 'nothing reached the terminal without a pass');
  } finally { process.env.CODE_APPS = before; }
});
