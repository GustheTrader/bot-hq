/**
 * The conversation page size comes straight from a query string, so `limit` and `beforeSeq` must be
 * numbers before they reach SQLite: LIMIT -5 means "no limit" and LIMIT NaN makes better-sqlite3 throw.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.ORGO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret';
test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* open on Windows */ } });

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const S = await import('../src/store.js');

const user = newId('usr');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@e.test`, user, now());
const bot = newId('bot');
db.prepare("INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,created_at,updated_at) VALUES (?,?,'Rows','','','','circle','blue','personal',?,?)")
  .run(bot, user, now(), now());
for (let i = 0; i < 700; i++) S.appendRow(bot, 'message', { role: 'user', text: `row ${i}` } as any);

const count = (opts: Parameters<typeof S.listRows>[1]) => S.listRows(bot, opts).length;

test('the default page is 200 rows, newest last', () => {
  assert.equal(count({}), 200);
  const rows = S.listRows(bot, {});
  assert.equal(rows[rows.length - 1].seq, 700, 'the newest row is the last one on the page');
});

test('a negative or zero limit cannot turn into "no limit"', () => {
  // LIMIT -5 means every row in SQLite: 700 rows, past the 500 cap the page is supposed to have.
  assert.equal(count({ limit: -5 }), 200, 'an unusable page size falls back to the default');
  assert.equal(count({ limit: 0 }), 200);
});

test('a non-numeric limit cannot reach SQLite as NaN', () => {
  assert.equal(count({ limit: Number('abc') }), 200);
  const fallback = S.listRows(bot, { limit: Number('abc') });
  assert.equal(fallback[fallback.length - 1].seq, 700, 'the fallback still returns the newest page');
  assert.equal(count({ limit: 10_000 }), 500);
  assert.equal(count({ limit: Number.POSITIVE_INFINITY }), 500);
});

test('a fractional limit is truncated, and a sub-one limit becomes one row', () => {
  assert.equal(count({ limit: 12.9 }), 12);
  assert.equal(count({ limit: 0.5 }), 1);
});

test('the newest page and the older page agree about the cursor', () => {
  const newest = S.listRows(bot, { limit: 10 });
  const older = S.listRows(bot, { limit: 10, beforeSeq: newest[0].seq });
  assert.equal(newest.length, 10);
  assert.equal(older.length, 10);
  assert.ok(older[older.length - 1].seq < newest[0].seq, 'the older page ends before the newest starts');
});

test('a non-numeric cursor is ignored instead of throwing', () => {
  const rows = S.listRows(bot, { limit: 5, beforeSeq: Number('abc') });
  assert.equal(rows.length, 5, 'falls back to the newest page');
  assert.equal(rows[rows.length - 1].seq, 700, 'and still ends on the newest row');
  const negative = S.listRows(bot, { limit: 5, beforeSeq: -1 });
  assert.equal(negative.length, 5);
  assert.equal(negative[negative.length - 1].seq, 700);
});
