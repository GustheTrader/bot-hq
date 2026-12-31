/**
 * A request body that is missing or not JSON must be a 400 that says so. These two routes read c.req.json()
 * directly, so the parse threw out of the handler and Hono answered 500.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'body-json-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const { checkinsApi } = await import('../src/routes-proactive.js');
// The server creates the proactivity table at boot (index.ts -> initProactive); a test that imports the
// router alone must do the same, or every read throws "no such table".
const { initProactive } = await import('../src/proactive.js');
initProactive(() => {}, () => () => {}); // no turn-end hook needed here
const { revoptApi } = await import('../src/routes-revopt.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_json', 'j@e.test', 'Json', now());
const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'usr_json'); return c.text('ok'); });
const cookie = ((await signIn.request('/')).headers.get('set-cookie') ?? '').split(';')[0];

const put = (body?: string) => checkinsApi.request('/', {
  method: 'PUT',
  headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
  body,
});
const postTask = (body?: string) => revoptApi.request('/tasks', {
  method: 'POST',
  headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
  body,
});

test('saving check-in settings with no body is a 400, not a 500', async () => {
  const r = await put();
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /JSON object/i);
});

test('saving check-in settings with a body that is not JSON is a 400', async () => {
  for (const body of ['not json', '{', '[]', 'null']) {
    const r = await put(body);
    assert.equal(r.status, 400, body);
  }
});

test('real check-in settings still save', async () => {
  const r = await put(JSON.stringify({ enabled: true, times: ['09:00'], timezone: 'UTC' }));
  assert.equal(r.status, 200);
  const body = (await r.json()) as any;
  assert.equal(body.enabled, true);
  assert.deepEqual(body.times, ['09:00']);
});

test('creating a task with no body is a 400, not a 500', async () => {
  const r = await postTask();
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /JSON object/i);
});

test('creating a task with a body that is not JSON is a 400', async () => {
  for (const body of ['not json', '{', '[]']) {
    const r = await postTask(body);
    assert.equal(r.status, 400, body);
  }
});

test('a body sent as text or form data is judged here, not at the edge', async () => {
  // The app's edge only inspects a JSON media type, so these reach the handler and used to be 500s.
  for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
    const r = await checkinsApi.request('/', { method: 'PUT', headers: { cookie, 'content-type': type }, body: 'not json' });
    assert.equal(r.status, 400, type);
    const t = await revoptApi.request('/tasks', { method: 'POST', headers: { cookie, 'content-type': type }, body: '{' });
    assert.equal(t.status, 400, type);
  }
});

test('a real task body still gets past the guard to its own validation', async () => {
  // No team, so the route answers with its own "Pick a team for this task." — proof the body was read.
  const r = await postTask(JSON.stringify({ title: 'Follow up' }));
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /team/i);
});
