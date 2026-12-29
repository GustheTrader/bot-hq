import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Routine } from '@shared/types';
import { causeOf, routineHealth } from '../src/lib/routineHealth';

const routine = (over: Partial<Routine> & { id: string }): Routine => ({
  botId: 'bot_1', name: over.id, prompt: '', schedule: '0 9 * * *', timezone: 'UTC',
  enabled: true, nextRunAt: null, lastRunAt: null, description: 'Every day at 09:00',
  action: null, backup: null, lastStatus: 'ok', lastError: null, failureCount: 0, pausedByFailures: false,
  ...over,
});

const FIXTURE: Routine[] = [
  routine({ id: 'ok' }),
  routine({ id: 'no-run-yet', lastStatus: null }),
  routine({ id: 'broken-auth', lastStatus: 'failed', lastError: '401 Unauthorized from the model', failureCount: 2 }),
  routine({ id: 'broken-logic', lastStatus: 'failed', lastError: 'threw while parsing the sheet', failureCount: 1 }),
  routine({ id: 'broken-timeout', lastStatus: 'failed', lastError: 'timed out after 600s', failureCount: 3 }),
  // Bot HQ pauses a routine because its runs failed, so the usual paused row is a failing one.
  routine({ id: 'paused-by-failures', enabled: false, lastStatus: 'failed', lastError: 'timed out after 600s', failureCount: 5, pausedByFailures: true }),
  routine({ id: 'paused-by-hand', enabled: false, lastStatus: 'ok' }),
];

const ids = (list: Routine[]) => list.map((r) => r.id);
const everyListed = (h: ReturnType<typeof routineHealth>) => [...h.healthy, ...h.groups.flatMap(([, list]) => list), ...h.paused];

test('every routine is on the screen exactly once', () => {
  const h = routineHealth(FIXTURE);
  const seen = ids(everyListed(h));
  assert.deepEqual([...seen].sort(), ids(h.all).sort(), 'no routine is left out of every list');
  assert.equal(new Set(seen).size, seen.length, `a routine is listed twice: ${seen.join(', ')}`);
});

test('a paused routine that failed is under Paused, not in a cause group as well', () => {
  const h = routineHealth(FIXTURE);
  const grouped = h.groups.flatMap(([, list]) => ids(list));
  assert.ok(!grouped.includes('paused-by-failures'), 'a switched-off routine is not failing now');
  assert.ok(ids(h.paused).includes('paused-by-failures'));
  assert.equal(h.paused.find((r) => r.id === 'paused-by-failures')!.lastError, 'timed out after 600s', 'its error is still shown');
});

test('the failing count is the routines that are on and broken', () => {
  const h = routineHealth(FIXTURE);
  assert.deepEqual(ids(h.failing).sort(), ['broken-auth', 'broken-logic', 'broken-timeout']);
  assert.equal(h.failing.length, h.groups.reduce((n, [, list]) => n + list.length, 0), 'every failing routine is in one group');
  assert.deepEqual(ids(h.healthy).sort(), ['no-run-yet', 'ok']);
  assert.equal(h.paused.length, 2);
});

test('causes group in the order a person fixes them: auth, then timeout, then logic', () => {
  const h = routineHealth(FIXTURE);
  assert.deepEqual(h.groups.map(([c]) => c), ['auth', 'timeout', 'logic']);
  assert.deepEqual(ids(h.groups[0]![1]), ['broken-auth']);
  assert.deepEqual(ids(h.groups[1]![1]), ['broken-timeout']);
  assert.deepEqual(ids(h.groups[2]![1]), ['broken-logic']);
});

test('the numbers stay the ones the screen showed before the split', () => {
  const h = routineHealth(FIXTURE);
  assert.equal(h.running.length, 5);
  assert.equal(h.successRate, 1 / 5, 'one of the five switched-on routines finished its last run');
  assert.equal(h.worstStreak, 5);
  assert.equal(routineHealth([]).successRate, 1, 'nothing switched on reads as nothing broken');
  assert.equal(routineHealth([]).worstStreak, 0);
});

test('an empty error line reads as a logic failure, not as auth', () => {
  assert.equal(causeOf(null), 'logic');
  assert.equal(causeOf(''), 'logic');
  assert.equal(causeOf('403 Forbidden'), 'auth');
  assert.equal(causeOf('ETIMEDOUT talking to the model'), 'timeout');
});