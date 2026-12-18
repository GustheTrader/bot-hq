/**
 * One row whose body is not JSON must not take a whole conversation down. Before this, every read of the thread
 * called JSON.parse on it and threw, so the chat page answered 500 and there was no way to see the good rows or
 * delete the bad one.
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
const good = (text: string) => S.appendRow('bot_r', 'message', { type: 'message', role: 'user', text } as any);
good('first');
// A body that is not JSON at all, the way a hand edit or a half-written migration leaves one.
db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES ('bot_r',1,900,900,'message','not json at all',?)").run(now());
const last = good('last');

test('the thread still reads, and the good rows are all there', () => {
  const rows = S.listRows('bot_r');
  assert.deepEqual(rows.map((r) => (r.body as any).text), ['first', 'last']);
  assert.equal(rows[rows.length - 1].seq, last.seq, 'newest last, as before');
});

test('the bad row is skipped, not returned half-built', () => {
  const rows = S.listRows('bot_r');
  assert.ok(!rows.some((r) => r.seq === 900), 'the corrupt row is not in the page');
  assert.ok(rows.every((r) => r.body && typeof r.body === 'object'));
});

test('reading the corrupt row on its own says nothing rather than throwing', () => {
  assert.equal(S.getRow('bot_r', 900), null);
  assert.ok(S.getRow('bot_r', last.seq));
});

test('the incremental read (afterRev) skips it too', () => {
  const rows = S.listRows('bot_r', { afterRev: 0 });
  assert.ok(rows.length >= 2);
  assert.ok(!rows.some((r) => r.seq === 900));
});

test('updating a row that was corrupt repairs it instead of throwing', () => {
  const row = S.updateRow('bot_r', 900, { type: 'message', role: 'user', text: 'fixed' } as any);
  assert.ok(row, 'the update answers with the row');
  assert.equal((row!.body as any).text, 'fixed');
  assert.equal((S.getRow('bot_r', 900)!.body as any).text, 'fixed');
});
