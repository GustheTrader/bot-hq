/**
 * What a failed agent run says to the person. The live server repeats `Error: unknown_execution`, and the turn's
 * notice row used to read "Something went wrong: unknown_execution" — a machine code with nothing to act on.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { describeRunError } = await import('../src/lib/run-error.js');

test('a bare machine code is named and given something to do', () => {
  const s = describeRunError(new Error('unknown_execution'));
  assert.match(s, /"unknown_execution"/, 'the code is kept, so a bug report can quote it');
  assert.match(s, /Try again/, 'and the person is told what to do');
  assert.match(s, /Settings/);
  assert.ok(!/^unknown_execution$/.test(s), 'not the bare code');
});

test('other codes look the same way', () => {
  for (const code of ['rate_limited', 'context_length_exceeded', 'invalid_api_key']) {
    assert.match(describeRunError(new Error(code)), new RegExp(`"${code}"`), code);
  }
});

test('a real sentence is passed through unchanged', () => {
  for (const msg of ['The model service is overloaded, try again shortly.', 'fetch failed', 'HTTP 502 Bad Gateway']) {
    assert.equal(describeRunError(new Error(msg)), msg);
  }
});

test('an empty failure still reads like a sentence', () => {
  assert.equal(describeRunError(new Error('')), 'the run failed');
  assert.equal(describeRunError(undefined), 'the run failed');
  assert.equal(describeRunError('   '), 'the run failed');
});

test('a string failure is handled, and a very long one is cut', () => {
  assert.equal(describeRunError('the run failed'), 'the run failed');
  const long = 'x'.repeat(500);
  const s = describeRunError(new Error(long));
  assert.equal(s.length, 300);
  assert.ok(s.endsWith('…'));
});
