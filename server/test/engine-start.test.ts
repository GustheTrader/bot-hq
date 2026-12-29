import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-start-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ENGINES_DIR = path.join(tmp, 'engines');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';
process.env.HERMES_BIN = path.join(tmp, 'no-such-hermes');

const { hasOwnWork, initEngines } = await import('../src/engine.js');
const { db } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents(); // adds bots.hidden, as index.ts does before initEngines
const { env } = await import('../src/env.js');

const home = (id: string) => { const d = path.join(env.enginesDir, id); fs.mkdirSync(d, { recursive: true }); return d; };
const schedule = (h: string, jobs: unknown) => { fs.mkdirSync(path.join(h, 'cron'), { recursive: true }); fs.writeFileSync(path.join(h, 'cron', 'jobs.json'), typeof jobs === 'string' ? jobs : JSON.stringify(jobs)); };
const board = (h: string, ...statuses: string[]) => {
  const k = new Database(path.join(h, 'kanban.db'));
  k.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
  for (const s of statuses) k.prepare('INSERT INTO tasks(status) VALUES (?)').run(s);
  k.close();
};

test('jobs on its schedule and unfinished tasks are work of a bot’s own', () => {
  const a = home('empty'); assert.equal(hasOwnWork(a), false);
  schedule(a, { jobs: [] }); board(a, 'done', 'archived'); assert.equal(hasOwnWork(a), false);
  const p = home('paused'); schedule(p, { jobs: [{ id: 'x', enabled: false }] }); assert.equal(hasOwnWork(p), false);
  const b = home('cron'); schedule(b, { jobs: [{ id: 'off', enabled: false }, { id: 'x', enabled: true }] }); assert.equal(hasOwnWork(b), true);
  const c = home('board'); board(c, 'done', 'ready'); assert.equal(hasOwnWork(c), true);
});

test('a file that cannot be read counts as work, so no job is missed', () => {
  const a = home('bad-cron'); schedule(a, '{'); assert.equal(hasOwnWork(a), true);
  const b = home('bad-board'); fs.writeFileSync(path.join(b, 'kanban.db'), 'not a database'); assert.equal(hasOwnWork(b), true);
});

test('server start leaves idle engines off, and starts the running and the busy ones', async (t) => {
  db.prepare("INSERT INTO users(id,email,name,created_at) VALUES ('u','u@example.com','U',1)").run();
  const bot = db.prepare("INSERT INTO bots(id,user_id,name,avatar_shape,avatar_color,created_at,updated_at,engine,engine_port) VALUES (?,'u',?,'blob','black',1,1,'managed',?)");
  bot.run('idle', 'Idle', 9871); bot.run('running', 'Running', 9872); bot.run('busy', 'Busy', 9873);
  schedule(home('busy'), { jobs: [{ id: 'x' }] });
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url) === 'http://127.0.0.1:9872/health') return Response.json({ ok: true });
    throw new Error('refused');
  });
  const said: string[] = [];
  t.mock.method(console, 'warn', (...a: unknown[]) => { said.push(a.join(' ')); });
  await initEngines();
  // Neither can finish here (no Hermes; the running one is nobody's), so each start that was tried reports why.
  for (let i = 0; i < 400 && !(said.some((s) => s.includes('running:')) && said.some((s) => s.includes('busy:'))); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(said.some((s) => s.startsWith('[engine] running:')), said.join('\n'));
  assert.ok(said.some((s) => s.startsWith('[engine] busy:')), said.join('\n'));
  assert.ok(!said.some((s) => s.startsWith('[engine] idle:')), said.join('\n'));
});
