import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = 'owner@example.com';
process.env.DEMO_EMAIL = 'Demo@Example.com';

const { db } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { api } = await import('../src/routes.js');
const { ownsComputer } = await import('../src/computer-owner.js');

// The computer already has its owner (the first account's main bot takes the computer's own agent), as on a real server.
const { findOrCreateUser } = await import('../src/routes.js');
findOrCreateUser('owner@example.com', 'Owner');

const demo = () => api.request('/auth/demo', { method: 'POST' });

test('the sign-in screen offers the demo, and one click signs in to its own outside account', async () => {
  assert.equal(((await (await api.request('/auth/me')).json()) as any).demoLogin, true);
  const r = await demo();
  assert.equal(r.status, 200, 'opens even though DEMO_EMAIL is not in ALLOWED_EMAILS');
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /grokbot_session=/);
  const me = ((await (await api.request('/auth/me', { headers: { cookie } })).json()) as any).user;
  assert.equal(me.email, 'demo@example.com');
  assert.equal(ownsComputer(me.id), false, 'not the computer’s owner');
  const again = await demo();
  assert.equal(again.status, 200);
  assert.equal((db.prepare('SELECT count(*) n FROM users WHERE email=?').get('demo@example.com') as any).n, 1, 'the same account each time');
});

test('a fresh server never hands the computer to the demo: refused if it would be the owner', async () => {
  const id = (db.prepare('SELECT id FROM users WHERE email=?').get('demo@example.com') as any).id;
  db.prepare("UPDATE bots SET engine='primary' WHERE user_id=?").run(id);
  assert.equal((await demo()).status, 403);
  db.prepare('UPDATE bots SET engine=NULL WHERE user_id=?').run(id);
});
