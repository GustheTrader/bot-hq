import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PORTRAITS, PORTRAIT_SHELVES, isPortraitPreset } from '@shared/portraits';
import { personaPatch } from '../src/lib/personas';

test('every portrait shelf holds twelve (Originals: eleven plus the make-your-own tile)', () => {
  for (const shelf of PORTRAIT_SHELVES) {
    assert.equal(shelf.slots.length + (shelf.maker ? 1 : 0), 12, shelf.name);
    for (const i of shelf.slots) assert.ok(PORTRAITS[i], `${shelf.name}: ${i} is a portrait`);
  }
  const all = PORTRAIT_SHELVES.flatMap((s) => s.slots);
  assert.equal(new Set(all).size, all.length, 'no portrait on two shelves');
});

test('the 5th Dimension shelf is the twelve cosmic portraits, appended so saved choices keep their place', () => {
  const cosmic = PORTRAIT_SHELVES.find((s) => s.name === '5th Dimension');
  assert.ok(cosmic);
  assert.deepEqual(cosmic.slots, Array.from({ length: 12 }, (_, k) => 59 + k));
  assert.equal(PORTRAITS[59], 'Star Navigator');
  assert.ok(isPortraitPreset('preset:70'));
  assert.equal(PORTRAITS[0], 'Chief', 'existing presets did not move');
});

const NOVA = { name: ' Nova ', label: 'Cosmic Navigator', description: '', instructions: '  ', avatarImage: 'preset:59', voice: 'luna', voiceSpeed: null, voiceLanguage: null };

test('a persona changes only the fields it fills in', () => {
  assert.deepEqual(personaPatch(NOVA, false), { label: 'Cosmic Navigator', avatarImage: 'preset:59', voice: 'luna' });
});

test('a persona renames the bot only when asked', () => {
  assert.equal(personaPatch(NOVA, true).name, 'Nova');
  assert.equal(personaPatch({ ...NOVA, voiceSpeed: 1 }, false).voiceSpeed, 1, 'a speed of 1x is still a choice');
});
