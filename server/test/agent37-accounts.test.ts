/**
 * Per-account boxes (boxes.ts): with COMPUTER_PROVIDER=agent37 every account (client) works on a sandbox of its own.
 * Pins: the owner keeps AGENT37_COMPUTER_ID, another account never lands on it, a box is created once and only when
 * AGENT37_PROVISION allows it, one box is never given to two accounts, and nothing a client reads names Agent37.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent37-accounts-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'agent37';
process.env.AGENT37_API_KEY = 'sk_test_key';
process.env.AGENT37_COMPUTER_ID = 'ownerbox01';
for (const k of ['HQ_LOCAL', 'AGENT37_FILES_API', 'AGENT37_USER', 'AGENT37_HOME', 'BOX_ROOT', 'ORGO_COMPUTER_ID', 'AGENT37_PROVISION', 'AGENT37_TEMPLATE', 'AGENT37_IDLE_SECONDS']) delete process.env[k];

type Captured = { url: string; method: string; body: any };
const calls: Captured[] = [];
/** Instances Agent37 knows, by id, with their status. */
const instances = new Map<string, string>([['ownerbox01', 'running'], ['clientbx01', 'running'], ['clientbx02', 'sleeping']]);
let created = 0;
let createDelayMs = 0;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input);
  const method = init.method ?? 'GET';
  let body: any;
  try { body = init.body ? JSON.parse(String(init.body)) : undefined; } catch { body = init.body; }
  calls.push({ url, method, body });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://api.agent37.com/v1/instances' && method === 'POST') {
    if (createDelayMs) await new Promise((r) => setTimeout(r, createDelayMs));
    const id = `newbox${String(++created).padStart(4, '0')}`;
    instances.set(id, 'running');
    return json(201, { id, status: 'running', url: `https://${id}.agent37.app` });
  }
  const m = url.match(/\/v1\/instances\/([a-z0-9]+)(\/exec|\/start)?$/);
  if (m) {
    const st = instances.get(m[1]);
    if (!st) return json(404, { error: { code: 'not_found', message: 'instance not found' } });
    if (m[2] === '/exec') return json(200, { exit_code: 0, stdout: `on ${m[1]}\n`, stderr: '' });
    if (m[2] === '/start') { instances.set(m[1], 'running'); return json(200, { id: m[1], status: 'starting' }); }
    return json(200, { id: m[1], status: st });
  }
  return json(500, { error: 'unexpected ' + url });
}) as unknown as typeof fetch;

after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const { env } = await import('../src/env.js');
const { box, boxFor } = await import('../src/box.js');
const boxes = await import('../src/boxes.js');
const { ensureComputer, refreshComputer, forgetBotFiles } = await import('../src/computer.js');

function account(id: string, opts: { owner?: boolean } = {}) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  db.prepare('INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(`bot_${id}`, id, id, opts.owner ? 'primary' : null, now(), now());
}
account('usr_owner', { owner: true });
account('usr_a');
account('usr_b');
account('usr_c');
account('usr_d');

const execHost = (c: Captured) => c.url.match(/instances\/([a-z0-9]+)\/exec$/)?.[1];
const noProvider = (s: string) => assert.doesNotMatch(s, /agent37|AGENT37|sk_|\.app\b/i, `client wording must not name the provider: ${s}`);

test('the owner keeps the server box; an account with none gets plain words, not the provider', async () => {
  assert.equal(boxes.boxIdFor('usr_owner'), 'ownerbox01');
  assert.equal(boxes.boxIdFor('usr_a'), null, 'another account never falls back to the owner\'s box');
  calls.length = 0;
  const r = await boxFor('usr_owner').bash('pwd');
  assert.equal(r.output, 'on ownerbox01\n');
  await assert.rejects(() => boxFor('usr_a').bash('pwd'), (e: any) => { noProvider(e.message); return e instanceof boxes.NoBoxError; });
  assert.equal(calls.filter(execHost).length, 1, 'no command was sent anywhere for the account without a box');
  const s = await refreshComputer('usr_a');
  assert.equal(s.status, 'error');
  noProvider(String(s.error));
});

test('an assigned box is that account\'s alone, and only one that exists under our key', async () => {
  await boxes.assignBox('usr_a', 'clientbx01');
  calls.length = 0;
  assert.equal((await boxFor('usr_a').bash('pwd')).output, 'on clientbx01\n');
  assert.equal((await box.bash('pwd')).output, 'on ownerbox01\n', 'the owner\'s box is untouched');
  await assert.rejects(() => boxes.assignBox('usr_b', 'clientbx01'), /already used/);
  await assert.rejects(() => boxes.assignBox('usr_b', 'ownerbox01'), /already used/, 'the server box stays the owner\'s');
  await assert.rejects(() => boxes.assignBox('usr_b', 'nosuchbox1'), /no instance/);
  await assert.rejects(() => boxes.assignBox('usr_b', '../etc'), /not an Agent37 instance id/);
  await assert.rejects(() => boxes.assignBox('usr_nobody', 'clientbx01'), /no such account/);
  assert.equal(boxes.boxIdFor('usr_b'), null);
  assert.equal((await ensureComputer('usr_a')), 'clientbx01');
  assert.equal((await refreshComputer('usr_a')).status, 'running');
});

test('a sleeping box counts as up: the next command wakes it, so no start is sent', async () => {
  await boxes.assignBox('usr_b', 'clientbx02');
  calls.length = 0;
  assert.equal(await ensureComputer('usr_b'), 'clientbx02');
  assert.equal(calls.some((c) => c.url.endsWith('/start')), false);
  assert.equal((await refreshComputer('usr_b')).status, 'running');
});

test('without AGENT37_PROVISION nothing is created; with it, one box per account, made once', async () => {
  calls.length = 0;
  await assert.rejects(() => ensureComputer('usr_c'), /not set up yet/);
  assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/instances')), false);

  env.agent37Provision = true;
  createDelayMs = 50;
  try {
    assert.equal((await refreshComputer('usr_c')).status, 'absent', 'before first use there is simply none yet');
    calls.length = 0;
    const [x, y, z] = await Promise.all([ensureComputer('usr_c'), ensureComputer('usr_c'), boxFor('usr_c').bash('pwd')]);
    const creates = calls.filter((c) => c.method === 'POST' && c.url === 'https://api.agent37.com/v1/instances');
    assert.equal(creates.length, 1, 'concurrent first uses create one box');
    assert.equal(x, y);
    assert.equal(z.output, `on ${x}\n`);
    assert.deepEqual(creates[0].body, { template: 'agent37-base', name: 'bothq-usr_c', metadata: { bothq_user: 'usr_c' }, auto_sleep: true, idle_timeout_seconds: 900 });
    assert.equal(boxes.assignedBox('usr_c'), x, 'saved, so a restart finds the same box');
    assert.equal(boxes.boxSource('usr_c'), 'assigned');
    calls.length = 0;
    await ensureComputer('usr_c');
    assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/instances')), false, 'never a second box');
  } finally {
    env.agent37Provision = false;
    createDelayMs = 0;
  }
});

test('deleting a bot of an account with no box creates nothing and runs nothing', async () => {
  env.agent37Provision = true;
  try {
    calls.length = 0;
    await forgetBotFiles('bot_usr_d');
    assert.equal(calls.length, 0);
    await forgetBotFiles('bot_usr_a');
    assert.equal(calls.filter(execHost).map(execHost).join(), 'clientbx01', 'cleanup runs on the bot\'s own account box');
  } finally {
    env.agent37Provision = false;
  }
});

test('the owner list shows every account with its box and where it came from', () => {
  const byId = Object.fromEntries(boxes.listBoxes().map((a) => [a.userId, a]));
  assert.deepEqual([byId.usr_owner.boxId, byId.usr_owner.source], ['ownerbox01', 'server']);
  assert.deepEqual([byId.usr_a.boxId, byId.usr_a.source], ['clientbx01', 'assigned']);
  assert.deepEqual([byId.usr_d.boxId, byId.usr_d.source], [null, null]);
});

test('clearing an assignment takes the box away from that account only', async () => {
  await boxes.assignBox('usr_b', null);
  assert.equal(boxes.boxIdFor('usr_b'), null);
  assert.equal(boxes.boxIdFor('usr_a'), 'clientbx01');
});

test('a failed box call reads as plain words to a client; the details stay in the log', () => {
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    const msg = boxes.clientBoxError(new Error('Agent37 POST /v1/instances/abc/exec: 503 wake_failed'), 'that download');
    noProvider(msg);
    assert.match(msg, /could not do that download/);
    assert.match(logged.join('\n'), /wake_failed/);
  } finally {
    console.warn = warn;
  }
});
