import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A check-in the bot answered silently has to count as one, or the streak the prompt talks about never moves.
 * Everything here goes through `initProactive`, so a test fails if the listener is never registered, if it stops
 * counting, or if the prompt stops reading the stored streak.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-streak-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { initProactive, setCheckins, fireCheckin } = await import('../src/proactive.js');

const sent: { botId: string; text: string }[] = [];
let listener: ((e: any) => void) | null = null;
initProactive(
  (botId, t) => sent.push({ botId, text: String(t.text ?? '') }),
  (fn) => {
    listener = fn as (e: any) => void;
    return () => { listener = null; };
  },
);

/** The hook the server registers: nothing counts unless initProactive handed one over. */
function endTurn(botId: string, over: Record<string, unknown> = {}) {
  assert.ok(listener, 'initProactive must register a turn-end listener');
  (listener as (e: any) => void)({
    botId,
    trigger: { type: 'system', text: '[check-in] Scheduled proactive check-in.' },
    outcome: 'completed',
    replies: [] as string[],
    ...over,
  });
}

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

/** What the scheduler reads back before it writes the prompt. */
const storedStreak = (userId: string) =>
  (db.prepare('SELECT silent_streak FROM proactivity WHERE user_id=?').get(userId) as { silent_streak: number }).silent_streak;

test('silent check-ins in a row are counted, and a message starts the count again', () => {
  const { userId, botId } = mkUser();
  endTurn(botId);
  endTurn(botId);
  assert.equal(storedStreak(userId), 2);
  endTurn(botId, { replies: ['Done — three things need you.'] });
  assert.equal(storedStreak(userId), 0, 'a check-in that sent something clears it');
});

test('a check-in that did not finish is neither silent nor a message', () => {
  const { userId, botId } = mkUser();
  endTurn(botId);
  for (const outcome of ['failed', 'stopped', 'removed', 'needs_input']) endTurn(botId, { outcome });
  assert.equal(storedStreak(userId), 1, 'a turn that never ran to the end says nothing about the bot choosing silence');
});

test('turns that are not check-ins are ignored', () => {
  const { userId, botId } = mkUser();
  endTurn(botId, { trigger: { type: 'system', text: 'Nightly tidy-up.' } });
  endTurn(botId, { trigger: { type: 'routine', routineId: 'r1', name: 'R', prompt: 'p' } });
  endTurn(botId, { trigger: { type: 'user', text: '[check-in] typed by hand' } });
  assert.equal(storedStreak(userId), 0);
});

test('a check-in that lands after the person switched primary bots still counts', () => {
  const { userId, botId } = mkUser();
  const second = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(second, userId, 'Second', 1, now(), now());
  db.prepare('UPDATE bots SET is_primary=0 WHERE id=?').run(botId);
  endTurn(botId);
  assert.equal(storedStreak(userId), 1);
});

test('after three silent check-ins the prompt says so, and it does not before', () => {
  const { userId, botId } = mkUser();
  sent.length = 0;
  for (let i = 0; i < 2; i++) endTurn(botId);
  fireCheckin(userId, storedStreak(userId)); // exactly what the scheduler does
  endTurn(botId);
  fireCheckin(userId, storedStreak(userId));
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.botId, botId);
  assert.doesNotMatch(sent[0]!.text, /stayed silent several times/);
  assert.match(sent[1]!.text, /stayed silent several times in a row/);
});
