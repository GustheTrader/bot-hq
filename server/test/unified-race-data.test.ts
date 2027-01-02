import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverUnifiedCardToTeams, readUnifiedCard, readUnifiedStatus, submitUnifiedGrade, unifiedEnabled } from '../src/unified-race-data.js';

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
    if (String(input).includes('/status')) return new Response(JSON.stringify({ published: true }), { status: 200 });
    return new Response(JSON.stringify({ publicationId: '2027-01-02:abc', races: [] }), { status: 200 });
  };
  const env = { UNIFIED_RACE_DATA_ENABLED: '1', UNIFIED_RACE_DATA_URL: 'http://unified.test', UNIFIED_RACE_DATA_KEY: 'k' };
  const card = await readUnifiedCard('2027-01-02', env, fetchImpl);
  assert.equal(card.publicationId, '2027-01-02:abc');
  const status = await readUnifiedStatus('2027-01-02', env, fetchImpl);
  assert.equal(status.body.published, true);
  const grade = await submitUnifiedGrade('2027-01-02', card.publicationId, { note: 'paper grade between the leaders' }, env, fetchImpl);
  assert.equal(grade.module, 'bot-hq');
  assert.equal(calls.length, 3);
});

test('agent teams receive a published card and not a quarantined one', async () => {
  let published = true;
  const fetchImpl: typeof fetch = async (input) => {
    if (String(input).includes('/status')) return new Response(JSON.stringify({ published, quarantined: !published }), { status: 200 });
    if (!published) throw new Error('quarantined card must not be read');
    return new Response(JSON.stringify({
      publicationId: '2027-01-02:abc',
      races: [{ runners: [{ sources: ['trd', 'twinspires', 'otb'], provenance: { trd: {}, twinspires: {}, otb: {} } }] }],
    }), { status: 200 });
  };
  const env = { UNIFIED_RACE_DATA_ENABLED: '1', UNIFIED_RACE_DATA_URL: 'http://unified.test', UNIFIED_RACE_DATA_KEY: 'k' };
  const delivered = await deliverUnifiedCardToTeams('2027-01-02', env, fetchImpl);
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.publicationId, '2027-01-02:abc');
  published = false;
  const blocked = await deliverUnifiedCardToTeams('2027-01-02', env, fetchImpl);
  assert.equal(blocked.delivered, false);
  assert.deepEqual(blocked.races, []);
});
