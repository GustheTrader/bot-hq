import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-provider-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, '.hermes');
fs.mkdirSync(process.env.HERMES_HOME_PRIMARY, { recursive: true });
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = '';
process.env.FREE_PROVIDER = 'hq-free';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { configApi } = await import('../src/routes-config.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const bot = (id: string, userId: string, engine: string) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, id, now(), now());
  db.prepare("UPDATE bots SET engine=?, provider='hq-free' WHERE id=?").run(engine, id);
};
user('usr_owner'); bot('bot_thoth', 'usr_owner', 'primary');
user('usr_out'); bot('bot_out', 'usr_out', 'managed');

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookieFor = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const patch = async (who: string, botId: string, body: object) => configApi.request(`/bots/${botId}/engine`, {
  method: 'PATCH', headers: { cookie: await cookieFor(who), 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('another account’s bot cannot be moved off the free model to one of the owner’s providers', async () => {
  const r = await patch('usr_out', 'bot_out', { provider: 'modal-deepseek' });
  assert.equal(r.status, 409);
  assert.equal((db.prepare('SELECT provider FROM bots WHERE id=?').get('bot_out') as any).provider, 'hq-free');
});

test('the free model itself, or a change of model alone, is still allowed', async () => {
  for (const body of [{ provider: 'hq-free' }, { model: 'deepseek-v4.1-flash' }]) {
    const r = await patch('usr_out', 'bot_out', body);
    assert.ok(r.status !== 409 && r.status !== 404 && r.status !== 401, `${JSON.stringify(body)} → ${r.status}`);
  }
});

test('the owner’s own bots may use any provider', async () => {
  const r = await patch('usr_owner', 'bot_thoth', { provider: 'modal-deepseek' });
  assert.ok(r.status !== 409 && r.status !== 404 && r.status !== 401, String(r.status));
});
