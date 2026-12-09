/**
 * A request body that is not JSON is a client mistake, and every route must say so: 400, never Hono's 500 and
 * never a 200 with the body silently dropped.
 *
 * The verdict comes from the body itself (`observeJsonBody` reads it first), not from the error's message, so a
 * handler that raises SyntaxError for its own reasons still answers 500. Routes that used to swallow the parse
 * failure — `PUT /api/backups`, `POST /api/board` — now answer 400 too.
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
app.route('/api', api);
app.route('/api/board', boardApi);
app.route('/api/backups', backupsApi);

// Two routes of its own, for the cases no real route can be made to produce.
app.post('/probe/echo', async (c) => c.json({ seen: await c.req.json() }));
app.post('/probe/fault', () => { throw new SyntaxError('Unexpected end of JSON input'); });
app.get('/probe/fault', () => { throw new SyntaxError('Unexpected end of JSON input'); });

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

test('routes that used to swallow the parse failure answer 400, not 200', async () => {
  // PUT /api/backups read the body with .catch(() => null) and saved "no changes" with a 200.
  const backups = await call('PUT', '/api/backups', '{"repo": ');
  assert.equal(backups.status, 400);
  assert.match(((await backups.json()) as any).error, /JSON/i);
  // POST /api/board went through a helper that did the same.
  const board = await call('POST', '/api/board', 'not json');
  assert.equal(board.status, 400);
  assert.match(((await board.json()) as any).error, /JSON/i);
});

test('a SyntaxError from a handler is still a 500, even when it looks like a JSON error', async () => {
  // What the handler raises is not evidence about the body: this one sends a perfectly good body and then fails.
  const r = await call('POST', '/probe/fault', '{"a":1}');
  assert.equal(r.status, 500);
  // Same error on a GET, where no body could have been wrong.
  const get = await app.request('/probe/fault');
  assert.equal(get.status, 500);
});

test('the body a handler reads is the one the client sent', async () => {
  // Reading a clone to make the verdict must not consume what the handler parses.
  const r = await call('POST', '/probe/echo', JSON.stringify({ hello: 'there', n: 3 }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { seen: { hello: 'there', n: 3 } });
});

test('methods and content types that carry no JSON body are left alone', async () => {
  const get = await app.request('/api/board', { headers: { cookie } });
  assert.equal(get.status, 200);
  // A form post is not JSON and is not this guard's business.
  const form = await app.request('/probe/fault', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a=1',
  });
  assert.equal(form.status, 500);
});
