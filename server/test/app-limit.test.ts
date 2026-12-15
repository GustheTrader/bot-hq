/**
 * The apps catalogue's page size comes from a query string. It used to be passed straight to slice(), so
 * `limit=abc` returned an empty list beside a non-zero total and `limit=-5` dropped the last five entries.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { appLimit, pageSize } = await import('../src/lib/paging.js');

const sliced = (n: number, raw: string | undefined) => Array.from({ length: n }, (_, i) => i).slice(0, appLimit(raw)).length;

test('a missing limit is the 120 default', () => {
  assert.equal(appLimit(undefined), 120);
  assert.equal(appLimit(''), 120);
});

test('a limit that is not a number is the default, not NaN', () => {
  // slice(0, NaN) is [], which is how the catalogue answered with an empty list and total: 40.
  assert.ok(Number.isNaN(Number('abc')));
  assert.deepEqual([1, 2, 3].slice(0, Number('abc')), []);
  assert.equal(appLimit('abc'), 120);
  assert.equal(sliced(40, 'abc'), 40);
});

test('a negative limit no longer drops items off the end', () => {
  // slice(0, -5) removes the last five rather than capping the front.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].slice(0, -5), [1, 2]);
  assert.equal(appLimit('-5'), 120);
  assert.equal(appLimit('0'), 120);
  assert.equal(sliced(40, '-5'), 40);
});

test('the shared helper takes its own default and cap', () => {
  assert.equal(pageSize(undefined, 50, 500), 50);
  assert.equal(pageSize('abc', 50, 500), 50);
  assert.equal(pageSize('900', 50, 500), 500);
});

test('a real limit is used and capped at 200', () => {
  assert.equal(appLimit('1'), 1);
  assert.equal(appLimit('3'), 3);
  assert.equal(appLimit('2.9'), 2);
  assert.equal(appLimit('1e9'), 200);
  assert.equal(appLimit('Infinity'), 120);
  assert.equal(sliced(400, '1e9'), 200);
});
