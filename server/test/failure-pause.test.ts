/**
 * The failure pause behind Composio's tool list: a service that fails as a whole (a revoked key answers 401 for
 * every call) must not be retried on every turn, and must not write the same warning each time.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { makeFailurePause } = await import('../src/lib/failure-pause.js');
// composio.ts reads env at import, so the last test needs a bootable environment.
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';

test('a key is not blocked before anything failed', () => {
  const p = makeFailurePause(60_000);
  assert.equal(p.blocked('usr_a', 1_000), false);
});

test('a failure blocks that key for the window, then lets it through', () => {
  const p = makeFailurePause(60_000);
  p.failed('usr_a', 1_000);
  assert.equal(p.blocked('usr_a', 1_000), true);
  assert.equal(p.blocked('usr_a', 60_999), true, 'still inside the minute');
  assert.equal(p.blocked('usr_a', 61_000), false, 'the window has passed');
});

test('one account failing does not silence another', () => {
  const p = makeFailurePause(60_000);
  p.failed('usr_a', 1_000);
  assert.equal(p.blocked('usr_b', 1_000), false);
});

test('a later failure restarts the window', () => {
  const p = makeFailurePause(1_000);
  p.failed('usr_a', 0);
  p.failed('usr_a', 900);
  assert.equal(p.blocked('usr_a', 1_500), true, 'counted from the second failure');
  assert.equal(p.blocked('usr_a', 1_900), false);
});

test('a working call clears the pause, and clear() forgets everything', () => {
  const p = makeFailurePause(60_000);
  p.failed('usr_a', 0);
  p.ok('usr_a');
  assert.equal(p.blocked('usr_a', 1), false);
  p.failed('usr_b', 0);
  p.clear();
  assert.equal(p.blocked('usr_b', 1), false);
});

test('the Composio tool list uses a one-minute pause', async () => {
  const { TOOLS_RETRY_MS } = await import('../src/composio.js');
  assert.equal(TOOLS_RETRY_MS, 60_000);
});
