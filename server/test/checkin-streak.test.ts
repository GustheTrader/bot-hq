import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A check-in the bot answered silently has to count as one, or the streak the prompt talks about never moves.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-streak-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { initProactive, setCheckins, fireCheckin, noteCheckinTurn } = await import('../src/proactive.js');

const sent: { botId: string; text: string }[] = [];
initProactive((botId, t) => sent.push({ botId, text: String(t.text ?? '') }));

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function mkUser(): { userId: string; botId: string } {
  const userId = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.com`, userId, now());
  const botId = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'Bot HQ', 1, now(), now());
  setCheckins(userId, { enabled: true, times: ['09:00'], timezone: 'UTC' });
  return { userId, botId };
}

const turn = (botId: string, over: Record<string, unknown> = {}) => ({
  botId,
  trigger: { type: 'system', text: '[check-in] Scheduled proactive check-in.' },
  outcome: 'completed',
  replies: [] as string[],
  ...over,
}) as any;

const streak = (userId: string) =>
  (db.prepare('SELECT silent_streak FROM proactivity WHERE user_id=?').get(userId) as { silent_streak: number }).silent_streak;

test('silent check-ins in a row are counted, and a message starts the count again', () => {
  const { userId, botId } = mkUser();
  noteCheckinTurn(turn(botId));
  noteCheckinTurn(turn(botId));
  assert.equal(streak(userId), 2);
  noteCheckinTurn(turn(botId, { replies: ['Done — three things need you.'] }));
  assert.equal(streak(userId), 0, 'a check-in that sent something clears it');
});

test('a check-in that did not finish is neither silent nor a message', () => {
  const { userId, botId } = mkUser();
  noteCheckinTurn(turn(botId));
  for (const outcome of ['failed', 'stopped', 'removed', 'needs_input']) noteCheckinTurn(turn(botId, { outcome }));
  assert.equal(streak(userId), 1, 'a turn that never ran to the end says nothing about the bot choosing silence');
});

test('turns that are not check-ins are ignored', () => {
  const { userId, botId } = mkUser();
  noteCheckinTurn(turn(botId, { trigger: { type: 'system', text: 'Nightly tidy-up.' } }));
  noteCheckinTurn(turn(botId, { trigger: { type: 'routine', routineId: 'r1', name: 'R', prompt: 'p' } }));
  noteCheckinTurn(turn(botId, { trigger: { type: 'user', text: '[check-in] typed by hand' } }));
  noteCheckinTurn(turn(botId, { botId: newId('bot') })); // not the user's primary bot
  assert.equal(streak(userId), 0);
});

test('after three silent check-ins the prompt says so, and it does not before', () => {
  const { userId, botId } = mkUser();
  sent.length = 0;
  fireCheckin(userId, 2);
  fireCheckin(userId, 3);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[0]!.text, /stayed silent several times/);
  assert.match(sent[1]!.text, /stayed silent several times in a row/);
  assert.equal(sent[0]!.botId, botId);
});
