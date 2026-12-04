import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = 'owner@example.com';

const { db } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const P = await import('../src/password-login.js');
const { api } = await import('../src/routes.js');

const login = (email: string, password: string, ip = '203.0.113.9') => api.request('/auth/password', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ email, password }),
});
const me = async () => ((await (await api.request('/auth/me')).json()) as any);

test('off until the owner sets a password; kept only as a hash', async () => {
  assert.equal((await me()).passwordLogin, false);
  assert.throws(() => P.setPassword('owner@example.com', 'short'), /at least 10/);
  P.setPassword('Owner@Example.com', 'correct horse battery');
  assert.equal((await me()).passwordLogin, true);
  const row = db.prepare('SELECT hash FROM password_logins WHERE email=?').get('owner@example.com') as any;
  assert.match(row.hash, /^scrypt\$/);
  assert.ok(!row.hash.includes('correct horse'));
});

test('the right password signs in and makes the account; a wrong one or an unknown address does not', async () => {
  P.resetPasswordLimits();
  const bad = await login('owner@example.com', 'wrong password!');
  assert.equal(bad.status, 401);
  const unknown = await login('nobody@example.com', 'correct horse battery');
  assert.equal(unknown.status, 401);
  assert.equal(((await unknown.json()) as any).error, ((await bad.json()) as any).error, 'the same answer for both');
  const good = await login(' OWNER@example.com ', 'correct horse battery');
  assert.equal(good.status, 200);
  assert.match(good.headers.get('set-cookie') ?? '', /grokbot_session=/);
  assert.ok(db.prepare('SELECT 1 FROM users WHERE email=?').get('owner@example.com'));
});

test('five wrong tries lock that address, even the right password, until the window passes', async () => {
  P.resetPasswordLimits();
  for (let i = 0; i < 5; i++) assert.equal((await login('owner@example.com', `nope-${i}-xxxxxx`, `198.51.100.${i}`)).status, 401);
  assert.equal((await login('owner@example.com', 'correct horse battery', '198.51.100.77')).status, 429);
  P.resetPasswordLimits();
  assert.equal((await login('owner@example.com', 'correct horse battery')).status, 200);
});

test('a removed password no longer signs in', async () => {
  P.resetPasswordLimits();
  assert.equal(P.removePassword('owner@example.com'), true);
  assert.equal((await login('owner@example.com', 'correct horse battery')).status, 401);
  assert.equal((await me()).passwordLogin, false);
});
