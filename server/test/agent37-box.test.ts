/**
 * Agent37 is a box provider, not a computer provider: `box.bash`/`readFile`/`writeFile` reach a sandbox over
 * exec, and the screen paths must refuse with a plain answer instead of an Orgo 401. These tests stub fetch and
 * pin the request shape (host, path, key header, body) so a refactor cannot quietly send exec to the wrong
 * endpoint — the control plane and the sandbox live on different hosts and the lifecycle path already shipped
 * once with a doubled `/v1`.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent37-box-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'agent37';
process.env.AGENT37_API_KEY = 'sk_test_key';
process.env.AGENT37_COMPUTER_ID = 'testbox';
// Anything a developer's shell exports would change the defaults these tests pin.
for (const k of ['HQ_LOCAL', 'AGENT37_FILES_API', 'AGENT37_USER', 'AGENT37_HOME', 'BOX_ROOT', 'ORGO_COMPUTER_ID']) delete process.env[k];

type Captured = { url: string; init: any; body: any };
const calls: Captured[] = [];
let reply: (call: Captured) => { status?: number; body?: unknown; raw?: string } = () => ({ status: 200, body: { exit_code: 0, stdout: '', stderr: '' } });

globalThis.fetch = (async (input: any, init: any = {}) => {
  let body: any;
  try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = init.body; } // the files API sends bytes
  const call: Captured = { url: String(input), init, body };
  calls.push(call);
  const r = reply(call);
  return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });

const { box } = await import('../src/box.js');
const { agent37 } = await import('../src/agent37.js');
const { screenFor, refreshComputer, ensureComputer } = await import('../src/computer.js');
const { env } = await import('../src/env.js');

const last = () => calls[calls.length - 1];

test('the box is Agent37 and it has no screens', () => {
  assert.equal(env.computerProvider, 'agent37');
  assert.equal(env.screens, false);
  assert.equal(env.agent37ComputerId, 'testbox');
  assert.equal(env.boxRoot, '/home/node/grokbot', 'bot files must land on the persistent volume, never /root');
});

test('bash goes to the sandbox exec endpoint with the key header', async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: 'hello\n', stderr: '' } });
  const r = await box.bash('echo hello', 45);
  assert.deepEqual(r, { output: 'hello\n', exit_code: 0 });
  assert.equal(last().url, 'https://sandbox.agent37.app/v1/instances/testbox/exec');
  assert.equal(last().init.headers['X-Agent37-Key'], 'sk_test_key');
  assert.equal(last().body.command, '{ echo hello\n} 2>&1', 'stderr joins stdout on the box, so their order is kept');
  assert.equal('user' in last().body, false, 'unset AGENT37_USER sends no user field, so Agent37 applies its own default');
  assert.equal(last().body.timeout_seconds, 45);
});

test('AGENT37_USER is forwarded when set', async () => {
  calls.length = 0;
  env.agent37User = 'root';
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: '', stderr: '' } });
  try {
    await box.bash('id -u', 10);
    assert.equal(last().body.user, 'root');
  } finally {
    env.agent37User = '';
  }
});

test('a non-zero exit code and stderr survive the round trip', async () => {
  reply = () => ({ status: 200, body: { exit_code: 7, stdout: 'out\n', stderr: 'boom\n' } });
  const r = await box.bash('false', 10);
  assert.equal(r.exit_code, 7);
  assert.equal(r.output, 'out\nboom\n');
});

test('exec clamps its timeout to what Agent37 will accept', async () => {
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: '' } });
  await box.bash('sleep 5', 5000);
  assert.equal(last().body.timeout_seconds, 900);
});

test('readFile returns null when the file is missing', async () => {
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: '__missing__\n' } });
  assert.equal(await box.readFile('/home/node/x/missing.txt'), null);
});

test('readFile decodes base64 from the box', async () => {
  const payload = Buffer.from('library file contents\n', 'utf8');
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: payload.toString('base64') } });
  const got = await box.readFile('/home/node/x/note.md');
  assert.ok(got);
  assert.equal(got.toString('utf8'), 'library file contents\n');
  assert.match(String(last().body.command), /base64 -w0/);
});

test('writeFile sends the bytes and restores the mode', async () => {
  calls.length = 0;
  reply = ({ body }) => {
    const cmd = String(body?.command ?? '');
    return { status: 200, body: { exit_code: 0, stdout: /echo ok|chmod /.test(cmd) ? 'ok' : '' } };
  };
  await box.writeFile('/home/node/grokbot/files/bot_x/notes.md', 'streamed\n', '0600');
  const commands = calls.map((c) => String(c.body?.command ?? ''));
  assert.ok(commands.some((c) => c.includes('mkdir -p') && c.includes('/home/node/grokbot/files/bot_x')), 'parent dir is created');
  assert.ok(commands.some((c) => c.includes(Buffer.from('streamed\n').toString('base64'))), 'content rides along base64');
  assert.ok(commands.some((c) => c.includes('chmod 0600')), 'mode is applied');
});

test('lifecycle calls use the control plane without a doubled /v1', async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: { id: 'testbox', status: 'running' } });
  const i = await agent37.getInstance('testbox');
  assert.equal(i.status, 'running');
  assert.equal(last().url, 'https://api.agent37.com/v1/instances/testbox');
  assert.ok(!last().url.includes('/v1/v1'));
});

test('a screen request on a headless box fails with the reason, not an Orgo error', async () => {
  await assert.rejects(() => screenFor('usr', 'bot_x'), /no screens/i);
});

test('a read that hit the exec output cap fails instead of returning a short file', async () => {
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: 'QUJD', truncated: true } });
  await assert.rejects(() => box.readFile('/home/node/x/big.bin'), /too large to read over exec/);
});

test('with AGENT37_FILES_API=1, files go over the files API: only a 404 is a missing file', async () => {
  env.agent37FilesApi = true;
  try {
    calls.length = 0;
    reply = ({ init }) => (init.method === 'PUT' ? { status: 200, raw: '' } : { status: 200, body: { exit_code: 0, stdout: '' } });
    await box.writeFile('/home/node/grokbot/files/bot_x/a.md', 'bytes\n', '0644');
    assert.equal(calls[0].url, 'https://testbox.agent37.app/v1/files/content?path=%2Fhome%2Fnode%2Fgrokbot%2Ffiles%2Fbot_x%2Fa.md');
    assert.equal(calls[0].init.method, 'PUT');
    assert.equal(Buffer.from(calls[0].init.body).toString(), 'bytes\n');
    assert.match(String(calls[1].body.command), /chmod 0644/);

    reply = ({ init }) => (init.method === 'PUT' ? { status: 200, raw: '' } : { status: 200, body: { exit_code: 1, stdout: 'chmod: denied' } });
    await assert.rejects(() => box.writeFile('/home/node/grokbot/files/bot_x/a.md', 'x', '0644'), /could not set the mode/);

    reply = () => ({ status: 200, raw: 'file body' });
    assert.equal((await box.readFile('/home/node/grokbot/files/bot_x/a.md'))?.toString(), 'file body');
    assert.equal(last().init.method, 'GET');
    reply = () => ({ status: 404, raw: 'nope' });
    assert.equal(await box.readFile('/home/node/grokbot/files/bot_x/gone.md'), null);
    reply = () => ({ status: 503, raw: 'down' });
    await assert.rejects(() => box.readFile('/home/node/grokbot/files/bot_x/a.md'), /503/, 'an outage is not a missing file');
  } finally {
    env.agent37FilesApi = false;
  }
});

test('the box status is read from Agent37 even with no ORGO_COMPUTER_ID', async () => {
  const { db, now } = await import('../src/db.js');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_status', 'status@example.com', 'status', now());
  // The computer's owner (its primary bot) uses AGENT37_COMPUTER_ID; other accounts get boxes of their own (boxes.ts).
  db.prepare("INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES ('bot_status','usr_status','status','primary',?,?)").run(now(), now());
  reply = () => ({ status: 200, body: { id: 'testbox', status: 'running' } });
  const s = await refreshComputer('usr_status');
  assert.equal(s.status, 'running');
  assert.doesNotMatch(String((s as any).error ?? ''), /ORGO_COMPUTER_ID/);
});

test('an empty file reads as empty, a failed read throws, and missing is null', async () => {
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: '' } });
  assert.equal((await box.readFile('/home/node/x/empty.txt'))?.length, 0);
  reply = () => ({ status: 200, body: { exit_code: 1, stdout: '', stderr: 'base64: Permission denied' } });
  await assert.rejects(() => box.readFile('/home/node/x/secret.txt'), /could not read/);
  reply = () => ({ status: 200, body: { exit_code: 0, stdout: '__missing__\n' } });
  assert.equal(await box.readFile('/home/node/x/gone.txt'), null);
});

test('a stopped box is started, and only marked running once Agent37 says so', async () => {
  calls.length = 0;
  let polls = 0;
  reply = ({ url, init }) => {
    if (url.endsWith('/start')) return { status: 200, body: { id: 'testbox', status: 'starting' } };
    if ((init.method ?? 'GET') === 'GET') return { status: 200, body: { id: 'testbox', status: polls++ === 0 ? 'stopped' : 'running' } };
    return { status: 200, body: {} };
  };
  assert.equal(await ensureComputer('usr_status'), 'testbox');
  assert.ok(calls.some((c) => c.url === 'https://api.agent37.com/v1/instances/testbox/start' && c.init.method === 'POST'), 'start was sent');
  assert.ok(polls >= 2, 'it polled until running');
  assert.equal((await refreshComputer('usr_status')).status, 'running');
});

test('HQ_LOCAL=1 never makes an Agent37 box this server\'s own shell', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', "import('./src/env.ts').then((m) => console.log(JSON.stringify([m.env.computerProvider, m.env.localBox])))"], {
    env: { ...process.env, COMPUTER_PROVIDER: 'agent37', HQ_LOCAL: '1', AGENT37_API_KEY: 'k' },
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()!), ['agent37', false]);
});
