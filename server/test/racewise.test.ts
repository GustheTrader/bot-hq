import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'racewise-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';
process.env.PROVIDER_KEYS_FILE = path.join(dir, 'keys.json');
delete process.env.RACEWISE_ANON_KEY;
delete process.env.RACEWISE_ANON_KEY_FILE;
process.env.RACEWISE_DB_URL = 'http://racewise.test/';

const { db, now } = await import('../src/db.js');
const { findTrack, parseDate, parseRaces, raceCard, raceSchedule, racewiseEnabled } = await import('../src/racewise.js');
const { offeredTools, policyFor } = await import('../src/agent/tools.js');

const user = (id: string, owner: boolean) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  db.prepare('INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(`bot_${id}`, id, id, owner ? 'primary' : null, now(), now());
};
user('owner', true);
user('guest', false);

test('tracks by code, key or name; unknown tracks are refused', () => {
  assert.equal(findTrack('SA')?.key, 'santa-anita');
  assert.equal(findTrack('santa-anita')?.key, 'santa-anita');
  assert.equal(findTrack('Tampa Bay Downs')?.key, 'tampa-bay-downs');
  assert.equal(findTrack('TAM')?.key, 'tampa-bay-downs');
  assert.equal(findTrack('delta downs')?.unverified, true);
  assert.equal(findTrack('Aqueduct'), null);
  assert.equal(findTrack(''), null);
});

test('race numbers as people write them', () => {
  assert.deepEqual(parseRaces('3, 5-7'), [3, 5, 6, 7]);
  assert.deepEqual(parseRaces('R4 R8 race2'), [2, 4, 8]);
  assert.deepEqual(parseRaces([9, '2', 2]), [2, 9]);
  assert.deepEqual(parseRaces(undefined), []);
  assert.throws(() => parseRaces('3; drop table'), /not a race number/);
  assert.throws(() => parseRaces('1-25'), /20 races or fewer/);
});

test('dates: today in Pacific time, or YYYY-MM-DD only', () => {
  const late = new Date('2027-01-02T06:30:00Z'); // 10:30 PM on Jan 1 in Los Angeles
  assert.equal(parseDate(undefined, late), '2027-01-01');
  assert.equal(parseDate('tomorrow', late), '2027-01-02');
  assert.equal(parseDate('2027-01-03', late), '2027-01-03');
  assert.throws(() => parseDate('2027-01-03&select=*', late), /YYYY-MM-DD/);
});

test('not offered without a key, and never to another account\'s bots', async () => {
  assert.equal(racewiseEnabled(), false);
  assert.ok(!offeredTools(true).some((t) => t.name === 'race_card'));
  await assert.rejects(raceCard('owner', { track: 'SA' }), /only for the bots of this computer/);
  process.env.RACEWISE_ANON_KEY = 'anon-test';
  assert.ok(offeredTools(true).some((t) => t.name === 'race_card'));
  assert.equal(policyFor('owner', 'race_card', {}).decision, 'allow', 'reading needs no approval');
  await assert.rejects(raceCard('guest', { track: 'SA' }), /only for the bots of this computer/);
});

test('reads the saved card with the anon key and says what is missing', async () => {
  process.env.RACEWISE_ANON_KEY = 'anon-test';
  const calls: { url: string; headers: any }[] = [];
  const fake = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers });
    const body = url.includes('/ts_races?')
      ? [{ race_number: 3, post_time: '2027-01-01T21:30:00Z', distance: '6f' }, { race_number: 5, post_time: '2027-01-01T22:30:00Z' }]
      : [{ race_number: 3, program_number: '1', name: 'Alpha', prime_power: 131.2 }, { race_number: 3, program_number: '2', name: 'Beta' }];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const card = await raceCard('owner', { track: 'Santa Anita', date: '2027-01-01', races: '3, 5, 7' }, fake);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.url.startsWith('http://racewise.test/rest/v1/') && c.headers.apikey === 'anon-test'));
  assert.match(calls[0]!.url, /race_date=eq\.2027-01-01&track_key=eq\.santa-anita&race_number=in\.\(3,5,7\)/);
  assert.equal(card.races.length, 2);
  assert.deepEqual(card.races[0]!.runners.map((r: any) => r.name), ['Alpha', 'Beta']);
  assert.ok(!('race_number' in card.races[0]!.runners[0]!));
  assert.ok(card.notes.some((n) => /Race 7 is not on the saved card/.test(n)));
  assert.ok(card.notes.some((n) => /Race 5 has no entries/.test(n)));
});

test('an empty day and a database error come back as answers the bot can pass on', async () => {
  process.env.RACEWISE_ANON_KEY = 'anon-test';
  const empty = (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
  const card = await raceCard('owner', { track: 'ded', date: '2027-01-01' }, empty);
  assert.ok(card.notes.some((n) => /No TwinSpires card is saved/.test(n)));
  assert.ok(card.notes.some((n) => /guessed this track's TwinSpires code/.test(n)));
  const sched = await raceSchedule('owner', { date: '2027-01-01' }, empty);
  assert.equal(sched.racing.length, 0);
  const down = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(raceCard('owner', { track: 'GP' }, down), /answered 503/);
  await assert.rejects(raceCard('owner', { track: 'Aqueduct' }, empty), /does not follow "Aqueduct"/);
});
