import { test } from 'node:test';
import assert from 'node:assert/strict';

import { dueSlot, firedSlot, minutesBetween, userWindow, windowFor } from '../src/lib/checkin-slots.js';

/** A check-in is a message the user expects at a time they chose, so "which slot is due" has to be exact. */

test('a slot is due at its own minute and for four minutes after', () => {
  assert.equal(dueSlot(['09:00'], '09:00'), '09:00');
  assert.equal(dueSlot(['09:00'], '09:01'), '09:00');
  assert.equal(dueSlot(['09:00'], '09:04'), '09:00');
});

test('a slot is not due before its time, nor after the window', () => {
  assert.equal(dueSlot(['09:00'], '08:59'), undefined);
  assert.equal(dueSlot(['09:00'], '09:05'), undefined);
  assert.equal(dueSlot(['09:00'], '09:20'), undefined, 'a normal tick twenty minutes late must not fire');
});

test('the catch-up window reaches a slot missed while the computer slept', () => {
  // A machine that slept through 09:00 comes back with a tick hours late: the window widens with the gap.
  assert.equal(dueSlot(['09:00'], '09:20', 120), '09:00');
  assert.equal(dueSlot(['09:00'], '10:59', 120), '09:00');
  assert.equal(dueSlot(['09:00'], '11:00', 120), undefined, 'two hours is the whole grace, not a day');
});

test('the window is the time since the last tick plus the grace, capped at two hours', () => {
  assert.equal(windowFor(null), 120, 'the first tick after a start knows nothing about the machine before it');
  assert.equal(windowFor(0), 5);
  assert.equal(windowFor(1), 6, 'a tick that just happened covers what fell due meanwhile');
  assert.equal(windowFor(30), 35, 'sleeping through 09:00 comes back with a tick 30 minutes late');
  assert.equal(windowFor(600), 120);
  assert.equal(windowFor(-5), 5, 'a clock that went backwards must not shrink below the grace');
});

test('the earliest slot wins, whatever order the times were stored in', () => {
  assert.equal(dueSlot(['09:30', '09:00'], '10:15', 120), '09:00');
  assert.equal(dueSlot(['11:00', '09:00'], '10:15', 120), '09:00', 'a slot still in the future is not a candidate');
});

test('a slot already delivered today does not shadow a later one, and never fires twice', () => {
  // 09:00 went out this morning; Bot HQ restarts at 10:15, so the 10:00 check-in is still owed.
  assert.equal(dueSlot(['09:00', '10:00'], '10:15', 120, '09:00'), '10:00');
  assert.equal(dueSlot(['09:00', '10:00'], '10:15', 120, '10:00'), undefined, 'later slots are not due yet');
  assert.equal(dueSlot(['09:00', '10:00'], '11:00', 120, '10:00'), undefined, 'nothing is re-delivered, even an hour late');
  assert.equal(dueSlot(['09:00'], '09:20', 120, '09:00'), undefined);
});

test('firedSlot reads today\'s slot out of last_fired and ignores another day', () => {
  assert.equal(firedSlot('2026-12-18 09:00', '2026-12-18'), '09:00');
  assert.equal(firedSlot('2026-12-17 09:00', '2026-12-18'), undefined, 'yesterday\'s check-in is not today\'s');
  assert.equal(firedSlot(null, '2026-12-18'), undefined);
  assert.equal(firedSlot(undefined, '2026-12-18'), undefined);
});

test('a slot at midnight is due at 00:00, and yesterday\'s 23:59 is not due after midnight', () => {
  assert.equal(dueSlot(['00:00'], '00:00'), '00:00');
  assert.equal(dueSlot(['00:00'], '00:04'), '00:00');
  assert.equal(dueSlot(['23:59'], '00:02'), undefined);
  assert.equal(dueSlot(['23:59'], '00:02', 120), undefined, 'no catch-up across midnight either');
});

test('a stored time that is not HH:MM is ignored, never fired', () => {
  assert.equal(dueSlot(['9:00', '9am', '', '24:00'], '09:00'), undefined);
  assert.equal(dueSlot(['9:00', '09:00'], '09:00'), '09:00', 'a good slot after a bad one still fires');
  assert.equal(dueSlot([undefined as unknown as string], '09:00'), undefined);
});

test('an empty list of times is due never', () => {
  assert.equal(dueSlot([], '09:00'), undefined);
  assert.equal(dueSlot([], '09:00', 120), undefined);
});

test('the window keeps reaching back to the slot already sent, so the rest of the day is not lost', () => {
  // A restart at 10:15 catches up 09:00. On the next tick the tick's own window is back to minutes, so without
  // this the 10:00 check-in (15 minutes late by then) would never be reached.
  const w = userWindow(1, '09:00', '10:16');
  assert.equal(w, 81);
  assert.equal(dueSlot(['09:00', '10:00'], '10:16', w, '09:00'), '10:00', 'the second slot still fires');
  assert.equal(dueSlot(['09:00', '10:00'], '10:16', 6, '09:00'), undefined, 'which is what a six-minute window does');
});

test('the widened window still stops at two hours and never reaches yesterday', () => {
  assert.equal(userWindow(0, '09:00', '11:00'), 120, 'an hour and a half after 09:00 is inside two hours');
  assert.equal(userWindow(0, '09:00', '18:00'), 120, 'a slot eight hours late is not delivered');
  assert.equal(userWindow(0, '09:00', '08:00'), 5, 'a clock that went backwards gets only the grace');
  assert.equal(userWindow(null, undefined, '09:20'), 120, 'nothing fired yet: the first tick keeps the full window');
  assert.equal(userWindow(1, undefined, '09:20'), 6, 'and later ticks are back to normal');
});

test('minutesBetween counts forward inside a day and goes negative backwards', () => {
  assert.equal(minutesBetween('09:00', '09:20'), 20);
  assert.equal(minutesBetween('09:00', '08:40'), -20);
  assert.equal(minutesBetween('23:00', '00:30'), -1350, 'the window never wraps: a slot is only due the same day');
});
