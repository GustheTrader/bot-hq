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
  assert.equal(Array.from(s).length, 300);
  assert.ok(s.endsWith('…'));
});

test('a rejection that is not an Error still carries its message', () => {
  // Some clients reject with `{ message }` rather than an Error; the text is just as useful.
  assert.equal(describeRunError({ message: 'provider unavailable' }), 'provider unavailable');
  assert.match(describeRunError({ message: 'rate_limited' }), /"rate_limited"/);
  assert.equal(describeRunError({ code: 500 }), 'the run failed');
});

test('cutting a long message never splits an emoji in half', () => {
  const s = describeRunError(new Error('😀'.repeat(400)));
  assert.ok(s.endsWith('…'));
  assert.equal(Array.from(s).length, 300, 'cut by code point');
  assert.ok(!s.includes('\uFFFD'), 'no replacement character from a half surrogate pair');
  assert.equal([...s].filter((c) => c === '😀').length, 299);
});
