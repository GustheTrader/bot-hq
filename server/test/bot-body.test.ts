/**
 * A request with no body, or a body that is not JSON, must be a 400 that says what is wrong — not a 500 from
 * the parse throwing inside the handler. Covers POST /api/bots and PATCH /api/bots/:id.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-body-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
// The server adds these bot columns at boot (index.ts); a test that imports the router alone must too.
(await import('../src/agent/subagents.js')).initSubagents();
await import('../src/agent/rooms.js');
const { api } = await import('../src/routes.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_body', 'b@e.test', 'Body', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_body', 'usr_body', 'Mine', now(), now());

const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'usr_body'); return c.text('ok'); });
const cookie = ((await signIn.request('/')).headers.get('set-cookie') ?? '').split(';')[0];

const call = (method: string, p: string, body?: string) =>
  api.request(p, { method, headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' }, body });

test('creating a bot with no body is a 400 that says so, not a 500', async () => {
  const r = await call('POST', '/bots');
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /JSON object/i);
});

test('creating a bot from a body that is not JSON is a 400', async () => {
  for (const body of ['not json', '{', '[]', 'null']) {
    const r = await call('POST', '/bots', body);
    assert.equal(r.status, 400, body);
  }
});

test('creating a bot from an object with no name is a 400, not a 500', async () => {
  for (const body of ['{}', JSON.stringify({ label: 'No name' }), JSON.stringify({ name: 42 })]) {
    const r = await call('POST', '/bots', body);
    assert.equal(r.status, 400, body);
    assert.match(((await r.json()) as any).error, /name/i, body);
  }
});

test('a valid body gets past the guard and reaches the create path', async () => {
  // Booting a real bot needs a screen, which this scratch environment has not got; filling the team makes
  // createBot refuse with its own 409, which proves the body was accepted instead of being called malformed.
  const { env } = await import('../src/env.js');
  const counted = () => (db.prepare("SELECT COUNT(*) n FROM bots WHERE COALESCE(kind,'agent')<>'team' AND COALESCE(hidden,0)=0").get() as any).n as number;
  // Whatever this machine's cap is, not a hardcoded 4.
  for (let i = counted(); i < env.maxBots; i++) {
    db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`bot_fill_${i}`, 'usr_body', `Fill ${i}`, now(), now());
  }
  assert.equal(counted(), env.maxBots, 'the team is at the cap');
  const r = await call('POST', '/bots', JSON.stringify({ name: 'Scout' }));
  assert.equal(r.status, 409);
  assert.match(((await r.json()) as any).error, /full/i);
});

test('changing a bot with no body is a 400 that says so, not a 500', async () => {
  const r = await call('PATCH', '/bots/bot_body');
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /JSON object/i);
});

test('changing a bot from a body that is not JSON is a 400', async () => {
  for (const body of ['not json', '{', '[]']) {
    const r = await call('PATCH', '/bots/bot_body', body);
    assert.equal(r.status, 400, body);
  }
});

test('a real, empty object still works: it changes nothing and answers with the bot', async () => {
  const r = await call('PATCH', '/bots/bot_body', '{}');
  assert.equal(r.status, 200);
  const body = (await r.json()) as any;
  assert.equal(body.bot.name, 'Mine');
});

test('a real change still lands', async () => {
  const r = await call('PATCH', '/bots/bot_body', JSON.stringify({ label: 'Lead' }));
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).bot.label, 'Lead');
});

test('an unknown bot is still a 404, not a 400', async () => {
  const r = await call('PATCH', '/bots/bot_nope', '{}');
  assert.equal(r.status, 404);
});
