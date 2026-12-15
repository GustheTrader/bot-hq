import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Check-in times arrive from a bot calling `set_checkins`, so a typo is silent unless this answers with one. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proactive-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { initProactive, getCheckins, setCheckins } = await import('../src/proactive.js');

initProactive(() => {});

function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}

test('a time that is not HH:MM is refused, not dropped', () => {
  const u = mkUser();
  // "9:00" and "9am" are how people write a time; both used to be filtered out and saved as nothing,
  // so the bot was told the change worked and no check-in ever fired.
  for (const bad of ['9:00', '9am', '24:00', '09:60', '0900', '']) {
    assert.throws(() => setCheckins(u, { enabled: true, times: [bad], timezone: 'UTC' }), /HH:MM/, `accepted ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(getCheckins(u).times, ['09:00', '16:30'], 'the stored times are untouched after a refused call');
});

test('a good time alongside a bad one is refused too, and says which one', () => {
  const u = mkUser();
  assert.throws(() => setCheckins(u, { enabled: true, times: ['09:00', '9:30'], timezone: 'UTC' }), /9:30/);
});

test('times that are all HH:MM are stored as given', () => {
  const u = mkUser();
  const r = setCheckins(u, { enabled: true, times: ['07:15', '00:05', '23:59'], timezone: 'Europe/London' });
  assert.deepEqual(r.times, ['07:15', '00:05', '23:59']);
  assert.equal(r.enabled, true);
  assert.equal(r.timezone, 'Europe/London');
});

test('turning check-ins on without any time is refused, and off is allowed', () => {
  const u = mkUser();
  assert.throws(() => setCheckins(u, { enabled: true, times: [], timezone: 'UTC' }), /at least one time/);
  const off = setCheckins(u, { enabled: false });
  assert.equal(off.enabled, false);
  assert.deepEqual(off.times, ['09:00', '16:30']);
});

test('more than six times a day is refused instead of quietly cut', () => {
  const u = mkUser();
  const many = ['01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00'];
  assert.throws(() => setCheckins(u, { enabled: true, times: many, timezone: 'UTC' }), /At most 6 check-ins a day/);
});

test('a timezone that is not a zone still throws, so the bot can ask for the right one', () => {
  const u = mkUser();
  assert.throws(() => setCheckins(u, { enabled: true, times: ['09:00'], timezone: 'Mars/Olympus' }));
});

fs.rmSync(dir, { recursive: true, force: true });
