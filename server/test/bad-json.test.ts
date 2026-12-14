/**
 * A request body that is not JSON is a client mistake, and every route must say so: 400, never Hono's 500,
 * never a 200 with the body silently dropped.
 *
 * The verdict comes from the bytes (`observeJsonBody` reads them before any handler runs), so a handler that
 * raises SyntaxError for its own reasons still answers 500, and routes that used to read the body with
 * `.catch(() => null)` cannot carry on with `{}`.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bad-json-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
await import('../src/agent/rooms.js');
const { api } = await import('../src/routes.js');
const { boardApi } = await import('../src/routes-board.js');
const { backupsApi } = await import('../src/routes-backups.js');
const { projectsApi } = await import('../src/routes-projects.js');
const { mcpApi } = await import('../src/mcp.js');
const { createSession } = await import('../src/lib/auth.js');
const { handleApiError } = await import('../src/lib/http-errors.js');
const { observeJsonBody } = await import('../src/lib/json-body.js');
const { Hono } = await import('hono');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_json', 'j@e.test', 'Json', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_json', 'usr_json', 'Mine', now(), now());

const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'usr_json'); return c.text('ok'); });
const cookie = ((await signIn.request('/')).headers.get('set-cookie') ?? '').split(';')[0];

// The real routers, wired the way index.ts wires them.
const app = new Hono();
app.use('*', observeJsonBody);
app.onError(handleApiError);
// Routes of its own, for the cases no real route can be made to produce. Registered before the routers so an
// exact path wins over the /api sub-app's wildcard.
app.post('/api/probe/echo', async (c) => c.json({ seen: await c.req.json() }));
app.post('/api/probe/fault', () => { throw new SyntaxError('Unexpected end of JSON input'); });
app.get('/api/probe/fault', () => { throw new SyntaxError('Unexpected end of JSON input'); });
app.route('/mcp', mcpApi);
app.route('/api/board', boardApi);
app.route('/api/backups', backupsApi);
app.route('/api/projects', projectsApi);
app.route('/api', api);

type Headers = Record<string, string>;
const call = (method: string, p: string, body?: string, type = 'application/json') =>
  app.request(p, { method, headers: body === undefined ? { cookie } : { cookie, 'content-type': type }, body });

test('a message with a body that is not JSON is a 400, not a 500', async () => {
  for (const body of ['not json', '{', '{"text":']) {
    const r = await call('POST', '/api/bots/bot_json/messages', body);
    assert.equal(r.status, 400, body);
    assert.match(((await r.json()) as any).error, /JSON/i, body);
  }
});

test('an approval answer that is not JSON is a 400, not a 500', async () => {
  const r = await call('POST', '/api/approvals/nope', '[');
  assert.equal(r.status, 400);
  // ...and a well-formed body still reaches the handler, which answers 404 for an approval that is not waiting.
  assert.equal((await call('POST', '/api/approvals/nope', JSON.stringify({ decision: 'allow' }))).status, 404);
});

test('routes that used to swallow the parse failure answer 400, not 200', async () => {
  // Each of these read its body with `.catch(() => null)` and carried on with {}:
  //   PUT /api/backups saved "no changes" and answered 200, POST /api/board complained about a missing title,
  //   POST /api/projects answered as though the client had sent an empty project.
  for (const [method, p] of [['PUT', '/api/backups'], ['POST', '/api/board'], ['POST', '/api/projects']] as const) {
    const r = await call(method, p, '{"name": ');
    assert.equal(r.status, 400, `${method} ${p}`);
    assert.match(((await r.json()) as any).error, /JSON/i, `${method} ${p}`);
  }
});

test('an empty body is a 400 on a route that needs one, and the route that ignores it still works', async () => {
  const messages = await call('POST', '/api/bots/bot_json/messages', '');
  assert.equal(messages.status, 400);
  assert.match(((await messages.json()) as any).error, /empty/i);
  // A POST with no body at all is none of this guard's business: nothing to parse, nothing to complain about.
  const noBody = await app.request('/api/board', { headers: { cookie } });
  assert.equal(noBody.status, 200);
});

test('a JSON media type is recognised by its type, not by a substring of the header', async () => {
  // application/merge-patch+json is JSON...
  const r = await call('PATCH', '/api/probe/echo', '{"a":', 'application/merge-patch+json');
  assert.equal(r.status, 400);
  // ...and a form post is not, even when its header mentions JSON: the route sees it exactly as before.
  const form = await app.request('/api/probe/fault', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded; note=application/json' },
    body: 'a=1',
  });
  assert.equal(form.status, 500);
});

test('a body too large to judge is left to the route, not buffered twice', async () => {
  // Past the cap the body is not read here, so the handler gets the request it always got (a 500 from its own
  // parse) — but the server never holds two copies of an arbitrarily large upload.
  const big = `{"pad":"${'x'.repeat(300 * 1024)}"`;
  const r = await call('POST', '/api/probe/echo', big);
  assert.equal(r.status, 500);
});

test('past the cap, a valid body still reaches the route whole', async () => {
  // The edge stops reading its copy at the cap and cancels it; the handler's copy must not lose a byte.
  const pad = 'y'.repeat(300 * 1024);
  const r = await call('POST', '/api/probe/echo', JSON.stringify({ pad }));
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).seen.pad.length, pad.length);
});

test('routes with optional fields refuse a body that is not JSON at any size', async () => {
  // Past the cap the edge does not judge the body, and these routes used to read a failed parse as {}: a PATCH
  // that changed nothing and answered 200.
  const big = `{"title":"${'x'.repeat(300 * 1024)}"`;
  for (const [method, p] of [['POST', '/api/board'], ['PATCH', '/api/board/nope'], ['PUT', '/api/backups']] as const) {
    const r = await call(method, p, big);
    assert.equal(r.status, 400, `${method} ${p}`);
    assert.match(((await r.json()) as any).error, /JSON/i, `${method} ${p}`);
  }
});

test('only application/*+json counts as a JSON type', async () => {
  // Not JSON types, so the edge leaves them alone and the route sees the request as sent (here: its own 500).
  for (const type of ['foo+json', 'text/x+json']) {
    assert.equal((await call('POST', '/api/probe/fault', '{"a":', type)).status, 500, type);
  }
  assert.equal((await call('POST', '/api/probe/echo', '{"a":', 'application/vnd.api+json')).status, 400);
});

test('a SyntaxError from a handler is still a 500, even when it looks like a JSON error', async () => {
  // An empty body neither: only the parse the edge marked is the client's mistake.
  assert.equal((await call('POST', '/api/probe/fault', '')).status, 500);
  // What the handler raises is not evidence about the body: this one sends a perfectly good body and then fails.
  assert.equal((await call('POST', '/api/probe/fault', '{"a":1}')).status, 500);
  // Same error on a GET, where no body could have been wrong.
  assert.equal((await app.request('/api/probe/fault')).status, 500);
});

test('the endpoints that answer in their own protocol keep doing so', async () => {
  // JSON-RPC says -32700 for a body it cannot parse; our 400 shape would be wrong on this path.
  const { mcpToken } = await import('../src/engine.js');
  const r = await app.request('/mcp/bot_json', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken('bot_json')}` },
    body: 'not json',
  });
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as any).error.code, -32700);
});

test('the body a handler reads is the one the client sent', async () => {
  // Reading a clone to make the verdict must not consume what the handler parses.
  const r = await call('POST', '/api/probe/echo', JSON.stringify({ hello: 'there', n: 3 }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { seen: { hello: 'there', n: 3 } });
});
