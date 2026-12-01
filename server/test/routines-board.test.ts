import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-board-test-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.ALLOWED_EMAILS = '';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { enqueue, runInBotQueue, waitingFor, deleteWaiting, handOffWaiting } = await import('../src/agent/loop.js');
const { botFiles } = await import('../src/github-backup.js');
const { initRoutines, runRoutine, unscheduleRoutine } = await import('../src/routines.js');
const { api } = await import('../src/routes.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const bot = (id: string, userId: string, name = id) => db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, name, now(), now());
user('usr_a'); bot('bot_work', 'usr_a', 'GnoesisWork'); bot('bot_help', 'usr_a', 'Helper'); bot('bot_help2', 'usr_a', 'Helper Two');
user('usr_b'); bot('bot_other', 'usr_b', 'Not yours');

const rows = (botId: string, kind: string) => (db.prepare('SELECT body FROM rows WHERE bot_id=? AND kind=? ORDER BY seq').all(botId, kind) as any[]).map((r) => JSON.parse(r.body));

// Keep every bot's queue busy, so queued work waits instead of starting a model turn.
const releases: (() => void)[] = [];
const block = (botId: string) => { void runInBotQueue(botId, () => new Promise<void>((r) => releases.push(r))); };
for (const id of ['bot_work', 'bot_help', 'bot_help2']) block(id);

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookie = (await signIn.request('/usr_a')).headers.get('set-cookie')!.split(';')[0];
const call = (p: string, method = 'GET', body?: unknown) => api.request(p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

const scheduled: string[] = [];
after(() => { for (const id of scheduled) unscheduleRoutine(id); });

test('work queued behind a busy bot is listed, and can be deleted before it runs', () => {
  enqueue('bot_work', { type: 'bot', fromBotId: 'bot_help', fromName: 'Helper', text: 'Fix the login test', depth: 1 });
  enqueue('bot_work', { type: 'routine', routineId: 'rt_x', name: 'Weekly recap', prompt: 'Recap the week' });
  const list = waitingFor('bot_work');
  assert.deepEqual(list.map((w) => [w.kind, w.label]), [['bot', 'From Helper'], ['routine', 'Routine: Weekly recap']]);
  assert.equal(deleteWaiting(list[1].id), true);
  assert.deepEqual(waitingFor('bot_work').map((w) => w.label), ['From Helper']);
  assert.match(rows('bot_work', 'event').at(-1).text, /Deleted from the queue: Routine: Weekly recap/);
});

test('a waiting hand-off can go to several other bots instead, still replying to whoever asked', () => {
  const [w] = waitingFor('bot_work');
  assert.equal(handOffWaiting(w.id, ['bot_help2', 'bot_work']), true, 'the bot itself is skipped');
  assert.deepEqual(waitingFor('bot_work'), []);
  const given = waitingFor('bot_help2');
  assert.deepEqual(given.map((x) => [x.kind, x.label, x.text]), [['bot', 'From Helper', 'Fix the login test']]);
  assert.equal(rows('bot_help2', 'message').at(-1).from.id, 'bot_help', 'the reply still goes to the bot that asked');
  assert.match(rows('bot_work', 'event').at(-1).text, /Handed to Helper Two: From Helper/);
});

test('the waiting API lists only this account’s bots and sends to them only', async () => {
  enqueue('bot_work', { type: 'user', text: 'Ship the report' });
  const list = ((await (await call('/waiting')).json()) as any).waiting;
  const mine = list.find((x: any) => x.text === 'Ship the report');
  assert.ok(mine);
  assert.equal((await call(`/waiting/${mine.id}/send`, 'POST', { botIds: ['bot_other'] })).status, 400, 'not another account’s bot');
  assert.equal((await call(`/waiting/${mine.id}/send`, 'POST', { botIds: ['bot_help'] })).status, 200);
  assert.equal(rows('bot_help', 'message').at(-1).text, 'Ship the report');
  assert.equal((await call(`/waiting/${mine.id}`, 'DELETE')).status, 404, 'gone once sent');
});

test('a GitHub backup routine is made for a bot, listed for the board, and runs without a model turn', async () => {
  const r = await call('/bots/bot_work/routines/backup', 'POST', { schedule: 'weekly', hour: 3, weekday: 5, timezone: 'UTC', include: { memory: true, skills: false, trace: true } });
  assert.equal(r.status, 200);
  const { routine } = (await r.json()) as any;
  scheduled.push(routine.id);
  assert.equal(routine.action, 'github-backup');
  assert.equal(routine.schedule, '0 3 * * 5');
  assert.deepEqual(routine.backup, { memory: true, skills: false, trace: true });
  const all = ((await (await call('/routines')).json()) as any).routines;
  assert.ok(all.some((x: any) => x.id === routine.id && x.botId === 'bot_work'));

  const turns: unknown[] = [];
  initRoutines((botId, t) => turns.push([botId, t]));
  runRoutine(routine.id);
  for (let i = 0; i < 40 && !rows('bot_work', 'notice').length; i++) await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(turns, [], 'no model turn');
  assert.match(rows('bot_work', 'notice').at(-1).text, /GitHub backup did not run: Connect GitHub first/);

  assert.equal((await call('/bots/bot_work/routines/backup', 'POST', { schedule: 'yearly' })).status, 400);
  assert.equal((await call('/bots/bot_work/routines/backup', 'POST', { schedule: 'daily', include: { memory: false, skills: false, trace: false } })).status, 400);
});

test('a routine can be sent to other bots, as copies or moved', async () => {
  const id = 'rt_recap';
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, 'bot_work', 'Daily recap', 'Recap today', '0 17 * * *', 'UTC', now());
  assert.equal((await call(`/routines/${id}/send`, 'POST', { botIds: ['bot_other'] })).status, 400);
  assert.equal((await call(`/routines/${id}/send`, 'POST', { botIds: ['bot_help', 'bot_help2'], move: true })).status, 200);
  const copies = db.prepare("SELECT id, bot_id, prompt, schedule FROM routines WHERE name='Daily recap' ORDER BY bot_id").all() as any[];
  scheduled.push(...copies.map((c) => c.id));
  assert.deepEqual(copies.map((c) => [c.bot_id, c.prompt, c.schedule]), [['bot_help', 'Recap today', '0 17 * * *'], ['bot_help2', 'Recap today', '0 17 * * *']]);
  assert.equal(db.prepare('SELECT 1 FROM routines WHERE id=?').get(id), undefined, 'moved off the first bot');
});

test('a bot’s backup files: only that bot, with a trace of messages and tool steps but never tool arguments', () => {
  const add = (seq: number, kind: string, body: object) => db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run('bot_help', 0, 1000 + seq, 1000 + seq, kind, JSON.stringify(body), Date.UTC(2026, 11, 1, 9, seq));
  add(1, 'message', { type: 'message', role: 'user', text: 'Check the build' });
  add(2, 'tool-call', { type: 'tool-call', callId: 'c1', name: 'run_code', label: 'Running code', status: 'done', args: { token: 'SECRET-ARG' }, summary: 'tests passed' });
  add(3, 'message', { type: 'message', role: 'assistant', text: 'All green.' });
  const base = { memory: true, hindsight: false, threads: false, skills: true, trace: false };
  const files = botFiles('usr_a', base, { only: 'bot_help', per: new Map([['bot_help', { trace: true }]]) });
  const names = [...files.keys()];
  assert.ok(names.every((n) => n.startsWith('bots/Helper/')), names.join(', '));
  const trace = files.get('bots/Helper/trace/2026-12.md')!;
  assert.match(trace, /Check the build/);
  assert.match(trace, /tool Running code \(run_code\) · done: tests passed/);
  assert.match(trace, /All green\./);
  assert.doesNotMatch(trace, /SECRET-ARG/);
  assert.equal(botFiles('usr_a', base).has('bots/Helper/trace/2026-12.md'), false, 'no trace unless asked for');
});
