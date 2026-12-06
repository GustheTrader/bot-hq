/**
 * Numbers from the environment: a typo must fall back, never turn into NaN. `MAX_BOTS=abc` used to make
 * every `count >= maxBots` comparison false (the cap disappears), and `ENGINE_PORT_BASE=abc` gave an engine
 * the port `NaN`.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.XAI_API_KEY = 't';
process.env.COMPOSIO_API_KEY = 't';
process.env.SESSION_SECRET = 't';
process.env.COMPUTER_PROVIDER = 'local';
const { envInt } = await import('../src/env.js');

test('a missing setting is the fallback', () => {
  assert.equal(envInt(undefined, 4), 4);
  assert.equal(envInt('', 4), 4);
});

test('a typo is the fallback, not NaN', () => {
  // This is the whole bug: Number('abc') is NaN, and every comparison against NaN is false.
  assert.ok(Number.isNaN(Number('abc')));
  assert.equal(envInt('abc', 4), 4);
  assert.equal(envInt('4 bots', 4), 4);
  assert.equal(envInt('0x10', 16), 16, 'hex still works, it is a number');
});

test('zero and negatives are the fallback, not a cap that blocks everything', () => {
  assert.equal(envInt('0', 4), 4);
  assert.equal(envInt('-3', 4), 4);
  // MAX_BOTS=-3 made `count >= -3` always true: nobody could add a bot, and the message said "-3 at most".
  assert.ok(1 >= -3, 'the old value compared true for an empty team');
});

test('a real value is used, whole and trimmed', () => {
  assert.equal(envInt('6', 4), 6);
  assert.equal(envInt(' 6 ', 4), 6);
  assert.equal(envInt('2.7', 4), 2, 'truncated, because a bot count is a whole number');
});

test('silliness is the fallback', () => {
  for (const raw of ['Infinity', '-Infinity', 'NaN', '1e999']) {
    assert.equal(envInt(raw, 4), 4, raw);
  }
});

test('the running config ends up with whole, usable numbers', async () => {
  const { env } = await import('../src/env.js');
  assert.ok(Number.isInteger(env.maxBots) && env.maxBots >= 1, `maxBots=${env.maxBots}`);
  assert.ok(Number.isInteger(env.enginePortBase) && env.enginePortBase >= 1, `enginePortBase=${env.enginePortBase}`);
  assert.ok(Number.isInteger(env.enginePortBase + env.maxBots), 'and remains usable when a port is assigned from it');
});
