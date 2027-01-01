import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The check-in prompt is built from whatever happens to be in the database, so a busy account can push it to
 * thousands of characters — including a whole stack trace from a routine that failed. These tests pin the prompt
 * to a readable size and make sure nothing is dropped without saying so.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-context-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = '***';
process.env.COMPOSIO_API_KEY = '***';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = '***';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { initProactive, setCheckins, fireCheckin } = await import('../src/proactive.js');

const sent: string[] = [];
initProactive((_botId, t) => sent.push(String(t.text ?? '')), () => () => {});

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const TRACE = 'Error: fetch failed ' + 'at async Client.fetch (/app/node_modules/undici/index.js:1:1) '.repeat(60);

/** A person with more of everything than the prompt has room for. */
function crowded(): { userId: string; botId: string } {
  const userId = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.com`, userId, now());
  const botId = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'Bot HQ', 1, now(), now());
  setCheckins(userId, { enabled: true, times: ['09:00'], timezone: 'UTC' });

  for (let i = 1; i <= 14; i++) {
    db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(newId('tsk'), botId, `Question ${i}`, 'needs_input', now(), now());
  }
  for (let i = 1; i <= 12; i++) {
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(newId('apr'), botId, i, `c${i}`, `send_email_${i}`, 'pending', now());
  }
  for (let i = 1; i <= 12; i++) {
    db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(newId('bot'), userId, `Helper ${i}`, 0, now(), now());
  }
  for (let i = 1; i <= 40; i++) {
    db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,last_run_at,created_at,last_status,last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(newId('rt'), botId, `Routine ${i}`, 'p', '0 9 * * *', 'UTC', 1, now() - 3600_000, now(), i === 1 ? 'failed' : 'ok', i === 1 ? TRACE : null);
  }
  return { userId, botId };
}

const promptFor = (userId: string) => {
  sent.length = 0;
  fireCheckin(userId, 0);
  assert.equal(sent.length, 1, 'a check-in was enqueued');
  return sent[0]!;
};

test('a crowded account still gets a short check-in prompt', () => {
  const { userId } = crowded();
  const prompt = promptFor(userId);
  assert.ok(prompt.length < 2000, `prompt was ${prompt.length} characters`);
});

/** The one line of the prompt that starts with `label`, so each list is checked on its own. */
const lineFor = (prompt: string, label: RegExp) => {
  const line = prompt.split('\n').find((l) => label.test(l));
  assert.ok(line, `no line matching ${label}`);
  return line!;
};

test('lists are cut to eight, and the prompt says how many were left out', () => {
  const { userId } = crowded();
  const prompt = promptFor(userId);
  const tasks = lineFor(prompt, /^Tasks waiting on the user:/);
  assert.equal((tasks.match(/Question \d+/g) ?? []).length, 8, 'tasks');
  assert.match(tasks, /and 6 more$/, '14 waiting, 8 shown');
  const routines = lineFor(prompt, /^Routines that ran in the last 12h:/);
  assert.equal((routines.match(/Routine \d+ \(/g) ?? []).length, 8, 'routines');
  assert.match(routines, /and 32 more$/, '40 ran, 8 shown');
  const approvals = lineFor(prompt, /^Pending approvals:/);
  assert.equal((approvals.match(/send_email_\d+/g) ?? []).length, 8, 'approvals');
  assert.match(approvals, /and 4 more$/, '12 pending, 8 shown');
  const team = lineFor(prompt, /^Team:/);
  assert.equal((team.match(/Helper \d+/g) ?? []).length, 8, 'team');
  assert.match(team, /and 4 more$/, '12 team bots, 8 shown');
});

test('a failure keeps its first line, not its stack trace', () => {
  const { userId } = crowded();
  const prompt = promptFor(userId);
  const failed = prompt.match(/\[failed: ([^\]]*)\]/)?.[1];
  assert.ok(failed, 'the failure is shown');
  assert.ok(failed!.length <= 60, `failure was ${failed!.length} characters`);
  assert.ok(failed!.length > 20, 'it is not cut to nothing');
  assert.match(failed!, /^Error: fetch failed/, 'it still says what went wrong');
  assert.match(failed!, /…$/, 'and says it was cut');
});

test('a very long name is cut, so one entry cannot fill the prompt', () => {
  const { userId, botId } = crowded();
  const long = 'Quarterly planning '.repeat(40); // 760 characters
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(newId('tsk'), botId, long, 'needs_input', now() - 60_000, now());
  const prompt = promptFor(userId);
  assert.ok(prompt.length < 2000, `prompt was ${prompt.length} characters`);
  const entry = lineFor(prompt, /^Tasks waiting on the user:/).match(/Quarterly planning[^;]*/)?.[0];
  assert.ok(entry, 'the long task is one of the eight shown');
  assert.ok(entry!.length <= 121, `entry was ${entry!.length} characters`);
  assert.match(lineFor(prompt, /^Tasks waiting on the user:/), /and 7 more$/, '15 waiting, 8 shown');
});

test('a quiet account reads the same as before', () => {
  const userId = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.com`, userId, now());
  const botId = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'Bot HQ', 1, now(), now());
  setCheckins(userId, { enabled: true, times: ['09:00'], timezone: 'UTC' });
  const prompt = promptFor(userId);
  assert.match(prompt, /No tasks waiting on the user\./);
  assert.match(prompt, /No pending approvals\./);
  assert.match(prompt, /No routines ran in the last 12h\./);
  assert.ok(!/and \d+ more/.test(prompt), 'nothing to count');
});
