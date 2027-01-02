import test from 'node:test';
import assert from 'node:assert/strict';
import { readUnifiedCard, submitUnifiedGrade, unifiedEnabled } from '../src/unified-race-data.js';

test('unified reader stays off by default', () => {
  assert.equal(unifiedEnabled({}), false);
});

test('bot-hq reads a published card and returns a paper grade', async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push(String(input));
    if (String(input).includes('/inbox')) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.payload.paper, true);
      return new Response(JSON.stringify({ module: 'bot-hq', kind: 'grade' }), { status: 201 });
    }
    return new Response(JSON.stringify({ publicationId: '2027-01-02:abc', races: [] }), { status: 200 });
  };
  const env = { UNIFIED_RACE_DATA_ENABLED: '1', UNIFIED_RACE_DATA_URL: 'http://unified.test', UNIFIED_RACE_DATA_KEY: 'k' };
  const card = await readUnifiedCard('2027-01-02', env, fetchImpl);
  assert.equal(card.publicationId, '2027-01-02:abc');
  const grade = await submitUnifiedGrade('2027-01-02', card.publicationId, { note: 'paper' }, env, fetchImpl);
  assert.equal(grade.module, 'bot-hq');
  assert.equal(calls.length, 2);
});
