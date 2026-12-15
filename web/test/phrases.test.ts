/**
 * The live caption's phrase rotation: a tick that is negative (the activity began on a clock slightly ahead of
 * this one) or fractional used to index outside the phrase list, and the caption rendered as nothing at all.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { activityPhrase } = await import('../src/lib/phrases.js');

const live = (kind: string, detail?: string) => ({ activity: { kind, detail, since: 0 } }) as any;

test('a whole tick walks the list', () => {
  const l = live('thinking');
  assert.equal(activityPhrase(l, [], 0), 'Thinking it through');
  assert.equal(activityPhrase(l, [], 1), 'Mulling it over');
  assert.equal(activityPhrase(l, [], 2), 'Putting it together');
  assert.equal(activityPhrase(l, [], 3), 'Thinking it through', 'and wraps');
});

test('a negative tick lands on a phrase instead of nothing', () => {
  const l = live('thinking');
  // list[-1] is undefined, which React renders as an empty caption.
  assert.equal(activityPhrase(l, [], -1), 'Putting it together');
  assert.equal(activityPhrase(l, [], -2), 'Mulling it over');
  assert.equal(activityPhrase(l, [], -3), 'Thinking it through');
  assert.equal(activityPhrase(l, [], -4), 'Putting it together');
  assert.equal(activityPhrase(l, [], -5), 'Mulling it over');
  assert.equal(activityPhrase(l, [], -7), 'Putting it together');
});

test('a fractional or unreadable tick still names the right phrase', () => {
  const l = live('working');
  assert.equal(activityPhrase(l, [], 1.5), 'Making progress', 'truncated to 1');
  assert.equal(activityPhrase(l, [], Number.NaN), 'Getting it done', 'the first phrase');
  assert.equal(activityPhrase(l, [], Number.POSITIVE_INFINITY), 'Getting it done');
  assert.equal(activityPhrase(l, [], Number.NEGATIVE_INFINITY), 'Getting it done');
});

test('one-phrase kinds and unknown kinds still answer', () => {
  assert.equal(activityPhrase(live('coding'), [], 5), 'Writing some code');
  assert.equal(activityPhrase(live('not-a-kind'), [], -1), 'Chipping away');
});
