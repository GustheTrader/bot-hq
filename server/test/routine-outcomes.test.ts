/**
 * Routine results: a failed run is recorded as failed, repeated failures pause the routine with one notice, and stops,
 * restarts and runs that never started do not count. Turns run for real against a fake engine. Also the standing
 * instructions for check-ins. The database starts as the one from before these columns existed.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-outcomes-'));
process.env.NODE_ENV = 'test';
process.env.GROK_TEST_NO_SCREEN = '1';
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.ALLOWED_EMAILS = '';

// A fake engine: answers, fails, or holds the turn open, as `mode` says.
let mode: 'ok' | 'fail' | 'hold' = 'ok';
const inputs: string[] = [];
const engine = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    inputs.push(JSON.parse(raw).input);
    if (mode === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'model\nis   down' } })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: response.output_text.delta\ndata: {"delta":"Done."}\n\n');
    if (mode === 'ok') res.end('event: response.completed\ndata: {"response":{}}\n\n');
  });
});
await new Promise<void>((r) => engine.listen(0, '127.0.0.1', () => r()));
process.env.HERMES_URL = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;

// The tables as the previous version left them, with a routine and check-ins in use.
{
  const old = new Database(process.env.DB_PATH);
  old.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, avatar_url TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE routines (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, name TEXT NOT NULL, prompt TEXT NOT NULL,
      schedule TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, created_at INTEGER NOT NULL, action TEXT);
    CREATE TABLE proactivity (user_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, times TEXT NOT NULL DEFAULT '["09:00","16:30"]',
      timezone TEXT NOT NULL DEFAULT 'UTC', last_fired TEXT, silent_streak INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    INSERT INTO users(id,email,name,created_at) VALUES ('usr','u@e.test','Sam',1);
    INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES ('usr',1,'["07:15"]','America/Chicago',1);
  `);
  old.pragma('foreign_keys = OFF');
  old.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,last_run_at,created_at) VALUES ('rt_old','bot','Old one','Do it','0 8 * * *',1,5,1)").run();
  old.close();
}

const { db, now, addColumn } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { enqueue, interrupt, isBotBusy, runInBotQueue, waitingFor, deleteWaiting, handOffWaiting } = await import('../src/agent/loop.js');
const { initRoutines, recordRun, runRoutine, scheduleRoutine, unscheduleRoutine } = await import('../src/routines.js');
const { fireCheckin, getCheckins, initProactive, setCheckins, MAX_CHECKIN_INSTRUCTIONS } = await import('../src/proactive.js');
const { MAX_ROUTINE_FAILURES, ROUTINE_FAILING_MS, listRoutines, toRoutine } = await import('../src/store.js');
const { api } = await import('../src/routes.js');
const { checkinsApi } = await import('../src/routes-proactive.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

for (const [id, primary] of [['bot', 1], ['bot2', 0]] as const) {
  db.prepare("INSERT INTO bots(id,user_id,name,is_primary,engine,created_at,updated_at) VALUES (?,?,?,?,'primary',?,?)").run(id, 'usr', id, primary, now(), now());
}
initRoutines(enqueue);
initProactive(enqueue, () => () => {}); // a routine's outcome is not a check-in
after(() => { for (const r of [...listRoutines('bot'), ...listRoutines('bot2')]) unscheduleRoutine(r.id); engine.closeAllConnections(); engine.close(); });

const signIn = new Hono();
signIn.get('/', (c) => { createSession(c, 'usr'); return c.text('ok'); });
const cookie = (await signIn.request('/')).headers.get('set-cookie')!.split(';')[0];
const call = (app: any, p: string, method: string, body: unknown) => app.request(p, { method, headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

const until = async (ok: () => boolean) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timed out'); };
const idle = () => until(() => !isBotBusy('bot') && !isBotBusy('bot2'));
const get = (id = 'rt') => toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
const run = async (m: typeof mode, id = 'rt') => { mode = m; runRoutine(id); await idle(); return get(id); };
const notices = () => (db.prepare("SELECT body FROM rows WHERE bot_id='bot' AND kind='notice'").all() as any[]).map((r) => JSON.parse(r.body).text).filter((t: string) => t.startsWith('Paused the routine'));

const failingSince = () => (db.prepare("SELECT failing_since f FROM routines WHERE id='rt'").get() as any).f;
/** As if the failures so far began long enough ago. */
const longAgo = () => db.prepare("UPDATE routines SET failing_since=? WHERE id='rt'").run(now() - ROUTINE_FAILING_MS);

beforeEach(() => {
  db.prepare("DELETE FROM routines WHERE id='rt'").run();
  db.prepare('DELETE FROM rows').run();
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES ('rt','bot','Digest','Write it','0 8 * * *',?)").run(now());
  scheduleRoutine(get());
});

test('an existing database gains the columns, and its routines and check-ins stay as they were', () => {
  const r = get('rt_old');
  assert.deepEqual([r.enabled, r.lastRunAt, r.lastStatus, r.lastError, r.failureCount, r.pausedByFailures], [true, 5, null, null, 0, false]);
  assert.deepEqual(getCheckins('usr'), { enabled: true, times: ['07:15'], timezone: 'America/Chicago', instructions: '' });
  // Again on the next start: nothing to do, nothing lost.
  addColumn('routines', 'failure_count', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('routines', 'failing_since', 'INTEGER');
  addColumn('proactivity', 'instructions', "TEXT NOT NULL DEFAULT ''");
  // The previous version's statements still work on the new tables.
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,action) VALUES ('rt_back','bot2','x','x','0 8 * * *','UTC',1,1,NULL)").run();
  assert.equal(get('rt_back').failureCount, 0);
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES ('usr2',0,'[]','UTC',1)`).run();
  assert.equal(getCheckins('usr2').instructions, '');
});

test('a failed run is recorded with a short reason, and a success clears the count', async () => {
  let r = await run('fail');
  assert.deepEqual([r.lastStatus, r.lastError, r.failureCount, r.enabled], ['failed', 'model is down', 1, true]);
  r = await run('fail');
  assert.equal(r.failureCount, 2);
  r = await run('ok');
  assert.deepEqual([r.lastStatus, r.lastError, r.failureCount], ['ok', null, 0]);
  assert.equal(failingSince(), null);
});

test('many failures in a short time (an outage) do not pause it', async () => {
  for (let i = 0; i < MAX_ROUTINE_FAILURES + 2; i++) await run('fail');
  assert.deepEqual([get().enabled, get().failureCount, notices().length], [true, MAX_ROUTINE_FAILURES + 2, 0]);
  initRoutines(enqueue);
  assert.equal(get().failureCount, MAX_ROUTINE_FAILURES + 2, 'a restart keeps the count');
  db.prepare("UPDATE routines SET enabled=0 WHERE id='rt'").run();
  assert.equal(get().pausedByFailures, false, 'paused by hand is not "paused itself"');
});

test('failing too often in a row pauses it, with one notice; resuming starts afresh', async () => {
  for (let i = 1; i < MAX_ROUTINE_FAILURES; i++) await run('fail');
  assert.equal(get().enabled, true);
  assert.deepEqual(notices(), []);
  longAgo();
  // Two at once: the second was already queued when the first one paused the routine.
  mode = 'fail'; runRoutine('rt'); runRoutine('rt'); await idle();
  let r = get();
  assert.deepEqual([r.enabled, r.pausedByFailures, r.failureCount, r.nextRunAt], [false, true, MAX_ROUTINE_FAILURES, null]);
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /“Digest”.*5 runs failed.*model is down.*resume/);
  await run('fail'); // by hand, while paused
  assert.equal(notices().length, 1);

  assert.equal((await call(api, '/routines/rt', 'PATCH', { enabled: true })).status, 200);
  r = get();
  assert.deepEqual([r.enabled, r.failureCount, r.pausedByFailures], [true, 0, false]);
  assert.equal((await run('fail')).enabled, true, 'one more failure does not pause it again');
});

test('the bot can resume it with update_routine, which also clears the count', async () => {
  db.prepare("UPDATE routines SET enabled=0, failure_count=5 WHERE id='rt'").run();
  const { mcpApi } = await import('../src/mcp.js');
  const { mcpToken } = await import('../src/engine.js');
  const res = await mcpApi.request('/bot', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcpToken('bot')}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_routine', arguments: { routine_id: 'rt', enabled: true } } }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual([get().enabled, get().failureCount], [true, 0]);
});

test('a run the user stops is not a failure', async () => {
  await run('fail');
  mode = 'hold'; const n = inputs.length;
  runRoutine('rt');
  await until(() => inputs.length > n);
  assert.equal(get().lastStatus, null, 'no result while it runs');
  interrupt('bot'); await idle();
  assert.deepEqual([get().lastStatus, get().failureCount], ['stopped', 1]);
});

test('a run that was only queued is not a failure, whether deleted, handed over or lost in a restart', async () => {
  let release: any;
  void runInBotQueue('bot', () => new Promise<void>((r) => { release = r; }));
  mode = 'fail'; await until(() => !!release);
  runRoutine('rt'); runRoutine('rt');
  assert.deepEqual([get().lastStatus, get().failureCount], [null, 0], 'queued: as a restart would leave it');
  const [a, b] = waitingFor('bot');
  deleteWaiting(a.id);
  assert.deepEqual([get().lastStatus, get().failureCount], ['skipped', 0]);
  handOffWaiting(b.id, ['bot2']);
  release(); await idle();
  assert.deepEqual([get().lastStatus, get().failureCount], ['skipped', 0], 'the other bot failing does not count here');
});

test('a full count on a routine that is switched on (resumed by an older server) is cleared at start', () => {
  db.prepare("UPDATE routines SET failure_count=5 WHERE id='rt'").run();
  initRoutines(enqueue);
  assert.equal(get().failureCount, 0);
});

test('a GitHub backup routine that cannot run is recorded as failed too', async () => {
  db.prepare("UPDATE routines SET action='github-backup', prompt='{}' WHERE id='rt'").run();
  runRoutine('rt');
  await until(() => get().lastStatus !== null);
  assert.deepEqual([get().lastStatus, get().lastError, get().failureCount], ['failed', 'Connect GitHub first.', 1]);
});

test('standing instructions are saved, limited in length, and reach the check-in turn', async () => {
  mode = 'ok';
  fireCheckin('usr', 0, true); await idle();
  assert.doesNotMatch(inputs.at(-1)!, /standing instructions/);

  const saved = await call(checkinsApi, '/', 'PUT', { instructions: '  Skip newsletters. Be brief. ' });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { enabled: true, times: ['07:15'], timezone: 'America/Chicago', instructions: 'Skip newsletters. Be brief.' });
  setCheckins('usr', { enabled: false }); // changing something else keeps them
  await run('fail');
  mode = 'ok'; fireCheckin('usr', 0, true); await idle();
  assert.match(inputs.at(-1)!, /\[check-in\][\s\S]*standing instructions[\s\S]*Skip newsletters\. Be brief\./);
  assert.match(inputs.at(-1)!, /Digest \(bot\) \[failed: model is down\]/, 'a failed routine is not reported as if it ran');

  assert.equal((await call(checkinsApi, '/', 'PUT', { instructions: 'x'.repeat(MAX_CHECKIN_INSTRUCTIONS + 1) })).status, 400);
  assert.equal((await call(checkinsApi, '/', 'PUT', { instructions: 5 })).status, 400);
  assert.equal(getCheckins('usr').instructions, 'Skip newsletters. Be brief.');
});

test('set_checkins changes the instructions and leaves the rest alone', async () => {
  const { mcpApi } = await import('../src/mcp.js');
  const { mcpToken } = await import('../src/engine.js');
  const before = getCheckins('usr');
  const res = await mcpApi.request('/bot', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcpToken('bot')}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_checkins', arguments: { instructions: 'Only money matters.' } } }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(getCheckins('usr'), { ...before, instructions: 'Only money matters.' });
});

// Last: there is no way back from stopping.
test('a run cut short by the server stopping is not a failure', async () => {
  (await import('../src/lib/stopping.js')).markStopping();
  const r = await run('fail');
  assert.deepEqual([r.lastStatus, r.failureCount], [null, 0]);
  recordRun('rt', 'ok');
  assert.equal(get().lastStatus, 'ok');
});
