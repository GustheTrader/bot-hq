import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGateTool, newQuestions, type GateApproval } from '../src/lib/gate';

const ask = (id: string): GateApproval => ({ id, botId: 'b', jobId: null, tool: 'gate:command', title: id, detail: '', createdAt: 0 });

test('only questions that were not there before are announced, and none on the first look', () => {
  assert.deepEqual(newQuestions(null, [ask('a')]), []);
  assert.deepEqual(newQuestions([], [ask('a')]).map((a) => a.id), ['a']);
  assert.deepEqual(newQuestions([ask('a')], [ask('a'), ask('b')]).map((a) => a.id), ['b']);
});

test('“always” on the gate’s own questions is for the job only', () => {
  assert.deepEqual(['gate:command', 'gate:file', 'GMAIL_SEND_EMAIL'].map(isGateTool), [true, true, false]);
});
