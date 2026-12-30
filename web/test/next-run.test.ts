import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRunLabel } from '../src/lib/nextRun';
import { daysBetweenIn } from '../src/lib/time';

const at = (iso: string) => Date.parse(iso);

test('a run due tomorrow is "tomorrow", also in the hour after midnight on the 25-hour day', () => {
  // 00:30 on 2026-11-01 in New York: the clocks go back at 02:00, so this day is 25 hours long and
  // now + 24 hours is still the 1st.
  const now = at('2026-11-01T04:30:00Z');
  const next = at('2026-11-02T14:00:00Z');
  assert.equal(daysBetweenIn(now, next, 'America/New_York'), 1, 'a calendar day apart, whatever its length');
  assert.equal(nextRunLabel(next, 'America/New_York', now), 'Next tomorrow 9:00 AM');
});

test('a run due the next day reads the same on ordinary days, across a month and a year end', () => {
  assert.equal(nextRunLabel(at('2026-12-31T09:00:00Z'), 'UTC', at('2026-12-30T12:00:00Z')), 'Next tomorrow 9:00 AM');
  assert.equal(nextRunLabel(at('2027-01-01T09:00:00Z'), 'Europe/Berlin', at('2026-12-31T12:00:00Z')), 'Next tomorrow 10:00 AM');
  // 23-hour day: the clocks go forward in New York at 02:00 on 2026-03-08.
  const now = at('2026-03-08T05:30:00Z');
  assert.equal(nextRunLabel(at('2026-03-09T13:00:00Z'), 'America/New_York', now), 'Next tomorrow 9:00 AM');
});

test('today and further out keep their labels', () => {
  assert.equal(nextRunLabel(at('2026-12-30T20:00:00Z'), 'UTC', at('2026-12-30T12:00:00Z')), 'Next today 8:00 PM');
  assert.equal(nextRunLabel(at('2027-01-03T09:00:00Z'), 'UTC', at('2026-12-30T12:00:00Z')), 'Next Sun 9:00 AM');
  assert.equal(nextRunLabel(at('2026-12-29T09:00:00Z'), 'UTC', at('2026-12-30T12:00:00Z')), 'Next Tue 9:00 AM',
    'a run time already in the past still shows its day rather than "today"');
  assert.equal(nextRunLabel(null, 'UTC'), '');
});

test('an unknown time zone falls back to the viewer instead of throwing', () => {
  const ts = at('2026-12-31T09:00:00Z');
  const now = at('2026-12-30T12:00:00Z');
  // The fallback is the viewer's own zone, so it has to read exactly like a call that never named one.
  assert.equal(nextRunLabel(ts, 'Mars/Olympus', now), nextRunLabel(ts, undefined, now));
});

test('the day count behind it is a calendar count, not an hours count', () => {
  const ny = 'America/New_York';
  // The 25-hour day: 24 hours on is still the 1st, which is why `now + 86_400_000` was not tomorrow.
  assert.equal(daysBetweenIn(at('2026-11-01T04:30:00Z'), at('2026-11-02T04:30:00Z'), ny), 0, 'still the 1st, 24h later');
  assert.equal(daysBetweenIn(at('2026-11-01T04:30:00Z'), at('2026-11-02T05:30:00Z'), ny), 1, 'the 2nd, 25h later');
  assert.equal(daysBetweenIn(at('2026-03-08T05:30:00Z'), at('2026-03-09T05:30:00Z'), ny), 1, '23-hour day');
  // The same two instants are a day apart in UTC and the same day in New York, so the count has to be taken
  // in the zone the label will be read in.
  assert.equal(daysBetweenIn(at('2026-11-01T04:30:00Z'), at('2026-11-02T04:30:00Z'), 'UTC'), 1);
});