/**
 * Relative-time labels in the sidebar lists and the transcript dividers: the day-based ones must follow
 * the calendar, not elapsed seconds, or a timestamp from two days ago reads "Yesterday" and a DST week
 * loses its "Yesterday" divider entirely.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// A zone with DST, so the calendar-vs-24-hours cases are real rather than theoretical. Set before the
// module is imported and before any Date is parsed; every timestamp below is local to this zone.
process.env.TZ = 'America/Los_Angeles';

const { dividerLabel, duration, elapsed, relativeShort } = await import('../src/lib/time');

const at = (iso: string) => new Date(iso).getTime();

test('sub-hour labels stay elapsed-based', () => {
  assert.equal(relativeShort(at('2026-11-30T09:00:00'), at('2026-11-30T09:00:00')), 'now');
  assert.equal(relativeShort(at('2026-11-30T08:59:20'), at('2026-11-30T09:00:00')), 'now');
  assert.equal(relativeShort(at('2026-11-30T08:20:00'), at('2026-11-30T09:00:00')), '40m');
  assert.equal(relativeShort(at('2026-11-30T08:00:00'), at('2026-11-30T09:00:00')), '1h');
});

test('the day boundary decides Yesterday, except within the first hour', () => {
  // Sunday 22:00 read at 01:00 on Monday: three hours, but a different day.
  assert.equal(relativeShort(at('2026-11-29T22:00:00'), at('2026-11-30T01:00:00')), 'Yesterday');
  // Inside the first hour "40m" is more useful than a day label, even across midnight.
  assert.equal(relativeShort(at('2026-11-29T23:40:00'), at('2026-11-30T00:20:00')), '40m');
});

test('24 to 48 hours is not Yesterday when it is two calendar days back', () => {
  // 47 hours: Saturday 10:00 read on Monday 09:00.
  assert.equal(relativeShort(at('2026-11-28T10:00:00'), at('2026-11-30T09:00:00')), '2d');
  // 24.7 hours across two midnights: Saturday 23:50 read on Monday 00:30.
  assert.equal(relativeShort(at('2026-11-28T23:50:00'), at('2026-11-30T00:30:00')), '2d');
});

test('older labels count calendar days, not 24-hour blocks', () => {
  // 69 hours from Saturday noon to Monday 09:00 is three calendar days.
  assert.equal(relativeShort(at('2026-11-27T12:00:00'), at('2026-11-30T09:00:00')), '3d');
  // 25 hours, one midnight: Sunday 08:00 read on Monday 09:00.
  assert.equal(relativeShort(at('2026-11-29T08:00:00'), at('2026-11-30T09:00:00')), 'Yesterday');
});

test('a clock-skewed future timestamp does not read Yesterday', () => {
  assert.equal(relativeShort(at('2026-11-30T09:05:00'), at('2026-11-30T09:00:00')), 'now');
});

test('transcript dividers keep Yesterday across a spring-forward day', () => {
  // 2026-03-08 is 23 hours long in Los Angeles. Reading at 00:30 on the 9th, "24 hours ago" is
  // 23:30 on the 7th, so a fixed-day subtraction loses the divider for the 8th entirely.
  const now = at('2026-03-09T00:30:00');
  assert.equal(dividerLabel(at('2026-03-08T22:00:00'), now), 'Yesterday 10:00 PM');
  assert.equal(dividerLabel(at('2026-03-09T00:10:00'), now), 'Today 12:10 AM');
  assert.equal(dividerLabel(at('2026-03-07T22:00:00'), now), 'Sat, Mar 7 10:00 PM');
});

test('transcript dividers keep Yesterday across a fall-back day', () => {
  // 2026-11-01 is 25 hours long in Los Angeles.
  const now = at('2026-11-02T00:30:00');
  assert.equal(dividerLabel(at('2026-11-01T22:00:00'), now), 'Yesterday 10:00 PM');
  assert.equal(dividerLabel(at('2026-10-31T22:00:00'), now), 'Sat, Oct 31 10:00 PM');
});

test('a divider from another year shows the year', () => {
  assert.equal(dividerLabel(at('2025-12-31T22:00:00'), at('2026-01-02T09:00:00')), 'Wed, Dec 31, 2025 10:00 PM');
});

test('elapsed and duration keep their shapes', () => {
  assert.equal(elapsed(12_000), '12s');
  assert.equal(elapsed(90_000), '1m');
  assert.equal(elapsed(3_900_000), '1h 5m');
  assert.equal(duration(8_000), '8s');
  assert.equal(duration(83_000), '1m 23s');
  assert.equal(duration(3_840_000), '1h 4m');
  assert.equal(elapsed(-5_000), '0s');
});
