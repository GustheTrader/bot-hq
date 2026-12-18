/**
 * One row whose body is not a JSON object must not take a whole conversation down. Before this, every read of the
 * thread called JSON.parse on it and threw, so the chat page answered 500 and there was no way to see the good
 * rows or delete the bad one.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-corrupt-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const S = await import('../src/store.js');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_r', 'r@e.test', 'R', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_r', 'usr_r', 'R', now(), now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_t', 'usr_r', 'T', now(), now());

const raw = (botId: string, seq: number, kind: string, body: string) =>
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,1,?,?,?,?,?)').run(botId, seq, 1000 + seq, kind, body, now());

S.appendRow('bot_r', 'message', { type: 'message', role: 'user', text: 'first' } as any);
// Bodies that are not a JSON object: not JSON at all, and valid JSON that is not an object.
raw('bot_r', 900, 'message', 'not json at all');
raw('bot_r', 901, 'message', 'null');
raw('bot_r', 902, 'message', '"a bare string"');
raw('bot_r', 903, 'message', '[1,2,3]');
const last = S.appendRow('bot_r', 'message', { type: 'message', role: 'user', text: 'last' } as any);

test('the thread still reads, and every good row is there', () => {
  const rows = S.listRows('bot_r');
  assert.deepEqual(rows.map((r) => (r.body as any).text), ['first', 'last']);
  assert.equal(rows[rows.length - 1].seq, last.seq, 'newest last, as before');
});

test('no row with a body that is not an object is returned', () => {
  const rows = S.listRows('bot_r');
  for (const seq of [900, 901, 902, 903]) assert.ok(!rows.some((r) => r.seq === seq), `seq ${seq}`);
  assert.ok(rows.every((r) => r.body && typeof r.body === 'object' && !Array.isArray(r.body)));
});

test('reading a bad row on its own says nothing rather than throwing', () => {
  for (const seq of [900, 901, 902, 903]) assert.equal(S.getRow('bot_r', seq), null, `seq ${seq}`);
  assert.ok(S.getRow('bot_r', last.seq));
});

test('the incremental read (afterRev) skips them too', () => {
  const rows = S.listRows('bot_r', { afterRev: 0 });
  assert.ok(rows.length >= 2);
  assert.ok(!rows.some((r) => r.seq >= 900 && r.seq <= 903));
});

test('a page fills past corrupt rows instead of answering empty', () => {
  // A fresh bot: three good rows, a run of six corrupt ones, then ten more. The corrupt rows sit in the middle,
  // so paging has to walk across them to reach the oldest rows.
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_p', 'usr_r', 'P', now(), now());
  const first = S.appendRow('bot_p', 'message', { type: 'message', role: 'user', text: 'p1' } as any);
  S.appendRow('bot_p', 'message', { type: 'message', role: 'user', text: 'p2' } as any);
  S.appendRow('bot_p', 'message', { type: 'message', role: 'user', text: 'p3' } as any);
  for (let i = 0; i < 6; i++) raw('bot_p', 4 + i, 'message', 'not json at all');
  // The corrupt rows were inserted behind appendRow's back, so put the counter past them before appending more.
  db.prepare('UPDATE bots SET next_seq=? WHERE id=?').run(10, 'bot_p');
  for (let i = 0; i < 10; i++) S.appendRow('bot_p', 'message', { type: 'message', role: 'user', text: `after ${i}` } as any);

  const page = S.listRows('bot_p', { limit: 5 });
  assert.equal(page.length, 5, 'a full page of good rows, not an empty one');
  assert.ok(!page.some((r) => r.seq >= 4 && r.seq <= 9), 'no corrupt row in the page');

  // Walking back with the cursor crosses the corrupt run and still reaches the oldest row.
  let cursor = page[0].seq;
  const seen: number[] = page.map((r) => r.seq);
  for (let i = 0; i < 10 && cursor; i++) {
    const older = S.listRows('bot_p', { limit: 5, beforeSeq: cursor });
    if (!older.length) break;
    seen.push(...older.map((r) => r.seq));
    cursor = older[0].seq;
  }
  assert.equal(seen.length, 13, 'every good row, exactly once');
  assert.ok(seen.includes(first.seq), 'the row before the corrupt run is still reachable');
});

test('updating a row that was corrupt repairs it instead of throwing', () => {
  const row = S.updateRow('bot_r', 900, { type: 'message', role: 'user', text: 'fixed' } as any);
  assert.ok(row, 'the update answers with the row');
  assert.equal((row!.body as any).text, 'fixed');
  assert.equal((S.getRow('bot_r', 900)!.body as any).text, 'fixed');
});

test('the bot list keeps a preview when its newest row is corrupt', () => {
  S.appendRow('bot_t', 'message', { type: 'message', role: 'user', text: 'hello there' } as any);
  raw('bot_t', 950, 'message', 'not json at all');
  const row = db.prepare('SELECT * FROM bots WHERE id=?').get('bot_t') as any;
  const bot = S.toBot(row);
  assert.equal(bot.lastPreview, 'hello there', 'the previous good message is the preview');
});

test('restoring pending questions skips a corrupt card instead of failing', () => {
  raw('bot_t', 960, 'card', 'not json at all');
  assert.doesNotThrow(() => S.restorePendingQuestions());
});
