import { test } from 'node:test';
import assert from 'node:assert/strict';

import { dueSlot, minutesBetween } from '../src/lib/checkin-slots.js';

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
  // The first tick after Bot HQ starts uses 120 minutes (CATCH_UP_MIN in proactive.ts): 09:00 wakes at 09:20.
  assert.equal(dueSlot(['09:00'], '09:20', 120), '09:00');
  assert.equal(dueSlot(['09:00'], '10:59', 120), '09:00');
  assert.equal(dueSlot(['09:00'], '11:00', 120), undefined, 'two hours is the whole grace, not a day');
});

test('the earliest slot in the window wins, as before', () => {
  assert.equal(dueSlot(['09:00', '09:03'], '09:04'), '09:00');
  assert.equal(dueSlot(['09:30', '09:00'], '09:04'), '09:00');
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

test('minutesBetween counts forward inside a day and goes negative backwards', () => {
  assert.equal(minutesBetween('09:00', '09:20'), 20);
  assert.equal(minutesBetween('09:00', '08:40'), -20);
  assert.equal(minutesBetween('23:00', '00:30'), -1350, 'the window never wraps: a slot is only due the same day');
});
