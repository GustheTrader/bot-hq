import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'library-upload-test-'));
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = '';
process.env.SANDBOX_OUTSIDE_BOTS = '0';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { configApi, uploadName } = await import('../src/routes-config.js');
const { env } = await import('../src/env.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_a', 'a@example.com', 'A', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_a', 'usr_a', 'A', now(), now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_b', 'b@example.com', 'B', now());

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookieFor = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const lib = path.join(env.onBox.files, 'bot_a');

const upload = async (who: string, files: { name: string; body: string }[]) => {
  const form = new FormData();
  for (const f of files) form.append('file', new File([f.body], f.name));
  return configApi.request('/bots/bot_a/files/upload', { method: 'POST', headers: { cookie: await cookieFor(who) }, body: form });
};

test('file names keep only their last part, with no control characters or leading dots', () => {
  assert.equal(uploadName('../../etc/passwd'), 'passwd');
  assert.equal(uploadName('C:\\Users\\me\\report.pdf'), 'report.pdf');
  assert.equal(uploadName('.bashrc'), 'bashrc');
  assert.equal(uploadName('a\nb.txt'), 'ab.txt');
  assert.equal(uploadName('..'), null);
});

test('uploads land in the bot’s Library under uploads/, and a taken name gets a number', async () => {
  const r = await upload('usr_a', [{ name: 'notes.txt', body: 'one' }, { name: 'notes.txt', body: 'two' }]);
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as any).saved, ['uploads/notes.txt', 'uploads/notes (2).txt']);
  assert.equal(fs.readFileSync(path.join(lib, 'uploads', 'notes.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(lib, 'uploads', 'notes (2).txt'), 'utf8'), 'two');
});

test('another account cannot upload into this bot', async () => {
  assert.equal((await upload('usr_b', [{ name: 'x.txt', body: 'x' }])).status, 404);
});

test('a link planted in the Library is never followed', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'keep');
  // uploads/ itself as a link out of the Library: refused.
  fs.rmSync(path.join(lib, 'uploads'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(lib, 'uploads'), 'junction'); // a junction on Windows, a plain link elsewhere
  assert.equal((await upload('usr_a', [{ name: 'secret.txt', body: 'overwritten' }])).status, 409);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'keep');
  fs.unlinkSync(path.join(lib, 'uploads'));
  fs.mkdirSync(path.join(lib, 'uploads'));
});

test('a file name that is a link gets a new name instead of being written through', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'keep');
  try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(lib, 'uploads', 'secret.txt')); } catch (e: any) {
    if (process.platform === 'win32' && e?.code === 'EPERM') return t.skip('Windows lets only administrators link a file');
    throw e;
  }
  const r = await upload('usr_a', [{ name: 'secret.txt', body: 'overwritten' }]);
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as any).saved, ['uploads/secret (2).txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'keep');
});

test('a bad name anywhere in a batch saves nothing', async () => {
  const before = fs.readdirSync(path.join(lib, 'uploads')).length;
  const r = await upload('usr_a', [{ name: 'fine.txt', body: 'a' }, { name: '..', body: 'b' }]);
  assert.equal(r.status, 400);
  assert.equal(fs.readdirSync(path.join(lib, 'uploads')).length, before);
});

test('a body larger than a whole batch may be is refused before it is read', async () => {
  const r = await configApi.request('/bots/bot_a/files/upload', {
    method: 'POST',
    headers: { cookie: await cookieFor('usr_a'), 'content-length': String(300 * 1024 * 1024), 'content-type': 'multipart/form-data; boundary=x' },
    body: '--x--',
  });
  assert.equal(r.status, 413);
});
