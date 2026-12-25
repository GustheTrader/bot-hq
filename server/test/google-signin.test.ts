/**
 * "Sign in with Google" is a plain link, so whatever its route answers is the page the person sees. When Composio
 * refuses to start the sign-in (a revoked key, an outage), they must land back on the sign-in page, told why.
 *
 * Run: npm test -w server
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'google-signin-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.APP_URL = 'http://hq.test';
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { composio } = await import('../src/composio.js');
const { db } = await import('../src/db.js');
const { api } = await import('../src/routes.js');
const attempts = () => (db.prepare('SELECT COUNT(*) n FROM login_attempts').get() as { n: number }).n;

test('a refused key sends the person back to the sign-in page and logs what to replace', async (t) => {
  t.mock.method(composio, 'create', async () => { throw Object.assign(new Error('Invalid API key: ak_**test'), { status: 401 }); });
  const logged = t.mock.method(console, 'error', () => {});
  const res = await api.request('/auth/google/start');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'http://hq.test/?login=error');
  assert.match(String(logged.mock.calls[0].arguments[0]), /COMPOSIO_API_KEY/);
  assert.equal(attempts(), 0);
});

test('a sign-in that starts goes to Google and is remembered', async (t) => {
  t.mock.method(composio, 'create', async () => ({ authorize: async () => ({ redirectUrl: 'https://connect.test/x', id: 'ca_1' }) }));
  const res = await api.request('/auth/google/start');
  assert.equal(res.headers.get('location'), 'https://connect.test/x');
  assert.equal(attempts(), 1);
});
