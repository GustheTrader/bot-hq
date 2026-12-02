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
delete process.env.HQ_LOCAL;
delete process.env.AGENT37_FILES_API;

type Captured = { url: string; init: any; body: any };
const calls: Captured[] = [];
let reply: (call: Captured) => { status?: number; body?: unknown } = () => ({ status: 200, body: { exit_code: 0, stdout: '', stderr: '' } });

globalThis.fetch = (async (input: any, init: any = {}) => {
  const call: Captured = { url: String(input), init, body: init?.body ? JSON.parse(String(init.body)) : undefined };
  calls.push(call);
  const r = reply(call);
  return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });

const { box } = await import('../src/box.js');
const { agent37 } = await import('../src/agent37.js');
const { screenFor } = await import('../src/computer.js');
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
  assert.equal(last().body.command, 'echo hello');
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
