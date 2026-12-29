import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DUET_URL, popOutDuet } from '../src/lib/duet';

const fake = (href: string | null) => {
  const went: string[] = [];
  const w = { opener: 'bothq' as unknown, focused: 0, focus() { this.focused++; }, location: { get href() { if (href === null) throw new Error('cross-origin'); return href; }, replace: (u: string) => { went.push(u); } } };
  return { w, went, open: (() => w) as unknown as typeof window.open };
};

test('a new Duet window goes to Duet, with no way back to Bot HQ’s window', () => {
  const f = fake('about:blank');
  assert.equal(popOutDuet(f.open), true);
  assert.deepEqual([f.went, f.w.opener, f.w.focused], [[DUET_URL], null, 1]);
});

test('a Duet window already open is brought forward, not reloaded', () => {
  const f = fake(null);
  assert.equal(popOutDuet(f.open), true);
  assert.deepEqual([f.went, f.w.focused], [[], 1]);
});

test('a blocked window falls back to the link', () => assert.equal(popOutDuet((() => null) as unknown as typeof window.open), false));
