/**
 * The failure pause behind Composio's tool list: a service that fails as a whole (a revoked key answers 401 for
 * every call) must not be retried on every tools/list, and must not write the same warning each time.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-'));
// Importing composio.ts opens the database, so point it at a scratch file before that import happens.
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { makeFailurePause } = await import('../src/lib/failure-pause.js');
const { composioTools, TOOLS_RETRY_MS } = await import('../src/composio.js');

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

test('the tool list is paused after a failure, and called again once the window passes', async () => {
  const pause = makeFailurePause(40);
  const calls: string[] = [];
  let down = true;
  const session = async (id: string) => {
    calls.push(id);
    if (down) throw new Error('401 InvalidAPIKey');
    return { tools: async () => [{ type: 'function', name: 'GMAIL_SEND_EMAIL' }] };
  };
  assert.deepEqual(await composioTools('usr_t', { session, pause }), []);
  assert.deepEqual(await composioTools('usr_t', { session, pause }), [], 'paused: no second round trip');
  assert.equal(calls.length, 1, 'one call, not two');

  await new Promise((r) => setTimeout(r, 60));
  down = false;
  const tools = await composioTools('usr_t', { session, pause });
  assert.equal(calls.length, 2, 'the window passed, so it tried again');
  assert.equal((tools[0] as any).name, 'GMAIL_SEND_EMAIL');

  await composioTools('usr_t', { session, pause });
  assert.equal(calls.length, 3, 'a working call clears the pause');
});

test('the Composio tool list uses a one-minute pause', () => {
  assert.equal(TOOLS_RETRY_MS, 60_000);
});
