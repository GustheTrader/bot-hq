import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-overdue-test-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');

const { db } = await import('../src/db.js');
const { overdueSince, toRoutine } = await import('../src/store.js');
const { scheduleRoutine, unscheduleRoutine } = await import('../src/routines.js');

const T = (s: string) => Date.parse(`2026-12-28T${s}Z`);
const hourly = (over: object) => ({ enabled: 1, schedule: '0 * * * *', timezone: 'UTC', created_at: T('00:30:00'), due_since: T('00:30:00'), last_run_at: null, ...over });
after(() => unscheduleRoutine('rt'));

test('a run that was due and never started is overdue; one that started, however long it takes, is not', () => {
  assert.equal(overdueSince(hourly({ last_run_at: T('08:00:00') }), T('10:30:00')), T('09:00:00'));
  assert.equal(overdueSince(hourly({ last_run_at: T('10:00:00') }), T('10:59:00')), null);
  assert.equal(overdueSince(hourly({ last_run_at: T('09:59:59.900') }), T('10:30:00')), null, 'a timer that fired a moment early');
  assert.equal(overdueSince(hourly({ last_run_at: T('08:00:00') }), T('09:01:00')), null, 'only just due');
  assert.equal(overdueSince(hourly({}), T('00:45:00')), null, 'new, not due yet');
  assert.equal(overdueSince(hourly({}), T('01:30:00')), T('01:00:00'), 'new, first run missed');
});

test('paused, event and unreadable schedules are never overdue, and time spent paused is not missed', () => {
  assert.equal(overdueSince(hourly({ enabled: 0 }), T('10:30:00')), null);
  assert.equal(overdueSince(hourly({ schedule: 'event:GMAIL' }), T('10:30:00')), null);
  assert.equal(overdueSince(hourly({ schedule: 'nonsense' }), T('10:30:00')), null);
  assert.equal(overdueSince(hourly({ last_run_at: T('02:00:00'), due_since: T('10:10:00') }), T('10:30:00')), null);
});

test('switching a routine on starts the count afresh', () => {
  const long = Date.now() - 7 * 86_400_000;
  db.prepare("INSERT INTO users(id,email,name,created_at) VALUES ('u','u@example.com','u',1)").run();
  db.prepare("INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES ('b','u','b',1,1)").run();
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,last_run_at,created_at,due_since) VALUES ('rt','b','Digest','x','0 8 * * *',1,?,?,?)").run(long, long, long);
  const read = () => toRoutine(db.prepare("SELECT * FROM routines WHERE id='rt'").get());
  assert.ok(read().overdueSince! > long);
  scheduleRoutine(read());
  assert.equal(read().overdueSince, null);
});
