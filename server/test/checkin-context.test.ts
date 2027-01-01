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

test('lists are cut to eight, and the prompt says how many were left out', () => {
  const { userId } = crowded();
  const prompt = promptFor(userId);
  assert.equal((prompt.match(/Question \d+/g) ?? []).length, 8, 'tasks');
  assert.match(prompt, /and 6 more/);
  assert.equal((prompt.match(/Routine \d+/g) ?? []).length, 8, 'routines');
  assert.match(prompt, /and 32 more/);
  assert.equal((prompt.match(/send_email_\d+/g) ?? []).length, 8, 'approvals');
  assert.match(prompt, /and 4 more/);
  assert.equal((prompt.match(/Helper \d+/g) ?? []).length, 8, 'team');
});

test('a failure keeps its first line, not its stack trace', () => {
  const { userId } = crowded();
  const prompt = promptFor(userId);
  assert.match(prompt, /Routine 1 \(Bot HQ\) \[failed: Error: fetch failed/);
  assert.ok(!/undici\.js:1:1\).*undici\.js:1:1\).*undici\.js:1:1\)/.test(prompt), 'the trace is not pasted in');
  assert.ok(prompt.includes('…'), 'the cut error says it was cut');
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
