/**
 * A request body that is not JSON must be answered 400 by every route, not only by POST /bots, which does it by
 * hand. Before this, a handler's `c.req.json()` threw and Hono answered 500 — so a client sending `{` was told the
 * server had broken. Also checks the guard is narrow: a real handler fault is still a 500, and a GET never turns
 * into a 400.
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
const { createSession } = await import('../src/lib/auth.js');
const { handleApiError, isBadJsonBody } = await import('../src/lib/http-errors.js');
const { Hono } = await import('hono');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_json', 'j@e.test', 'Json', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_json', 'usr_json', 'Mine', now(), now());

const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'usr_json'); return c.text('ok'); });
const cookie = ((await signIn.request('/')).headers.get('set-cookie') ?? '').split(';')[0];

// The real router, wired the way index.ts wires it.
const app = new Hono();
app.onError(handleApiError);
app.route('/api', api);

const call = (method: string, p: string, body?: string) =>
  app.request(p, {
    method,
    headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
    body,
  });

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
  const ok = await call('POST', '/api/approvals/nope', JSON.stringify({ decision: 'allow' }));
  assert.equal(ok.status, 404);
});

test('a real fault inside a handler is still a 500, not a 400', async () => {
  const broken = new Hono();
  broken.onError(handleApiError);
  broken.post('/boom', () => { throw new TypeError('database is on fire'); });
  broken.get('/boom', () => { throw new SyntaxError('Unexpected end of JSON input'); });
  const post = await broken.request('/boom', { method: 'POST', body: '{"a":1}' });
  assert.equal(post.status, 500);
  // A GET has no body to be wrong about, so its SyntaxError is not a client mistake either.
  const get = await broken.request('/boom');
  assert.equal(get.status, 500);
});

test('the guard only claims JSON parse errors on a request that could carry a body', () => {
  assert.equal(isBadJsonBody(new SyntaxError('Unexpected end of JSON input'), 'POST'), true);
  assert.equal(isBadJsonBody(new SyntaxError('Unexpected token < in JSON at position 0'), 'PATCH'), true);
  assert.equal(isBadJsonBody(new SyntaxError('Unexpected end of JSON input'), 'GET'), false);
  assert.equal(isBadJsonBody(new SyntaxError('something else'), 'POST'), false);
  assert.equal(isBadJsonBody(new TypeError('not json here'), 'POST'), false);
});
