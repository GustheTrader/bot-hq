import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Routine } from '../../server/src/types';
import { nextDue, sortRoutines } from '../src/lib/routineHealth';

const r = (id: string, over: Partial<Routine> = {}): Routine => ({
  id, botId: 'b', name: id, prompt: '', schedule: '0 * * * *', timezone: 'UTC', enabled: true, nextRunAt: null, lastRunAt: 1, description: '', action: null, backup: null,
  overdueSince: null, lastStatus: 'ok', lastError: null, failureCount: 0, pausedByFailures: false, ...over,
});
const ids = (list: Routine[]) => list.map((x) => x.id);

test('every routine is in one place, and only a finished run counts as healthy', () => {
  const all = [
    r('ok'), r('missed', { overdueSince: 5 }), r('stopped', { lastStatus: 'stopped' }), r('skipped', { lastStatus: 'skipped' }), r('running', { lastStatus: null }), r('new', { lastStatus: null, lastRunAt: null }),
    r('auth', { lastStatus: 'failed', lastError: 'Authentication required' }), r('slow', { lastStatus: 'failed', lastError: 'ETIMEDOUT' }), r('late', { lastStatus: 'failed', lastError: 'Timed out after 600s' }), r('odd', { lastStatus: 'failed', lastError: null }),
    r('off', { enabled: false }), r('off-failed', { enabled: false, lastStatus: 'failed' }), r('gave-up', { enabled: false, lastStatus: 'failed', lastError: '401', pausedByFailures: true }),
  ];
  const s = sortRoutines(all);
  assert.deepEqual(ids(s.healthy), ['ok']);
  assert.deepEqual(ids(s.unproven), ['missed', 'stopped', 'skipped', 'running', 'new']);
  assert.deepEqual(s.groups.map(([c, list]) => [c, ids(list)]), [['auth', ['auth', 'gave-up']], ['timeout', ['slow', 'late']], ['logic', ['odd']]]);
  assert.deepEqual(ids(s.paused), ['off', 'off-failed']);
  assert.equal(s.failing.length + s.healthy.length + s.unproven.length + s.paused.length, all.length);
});

test('the page looks again when the next routine that is on is due', () => {
  assert.equal(nextDue([r('a', { nextRunAt: 300 }), r('b', { nextRunAt: 200 }), r('off', { enabled: false, nextRunAt: 150 }), r('past', { nextRunAt: 50 })], 100), 200);
  assert.equal(nextDue([r('event')], 100), null);
});
