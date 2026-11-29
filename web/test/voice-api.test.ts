import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceApi } from '../src/voice/api';

// The server only hands back a record to a page that says it will send it (server/src/voice.ts).
test('starting a call says this page sends the record as a message', async () => {
  const real = globalThis.fetch;
  const sent: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    sent.push([url, JSON.parse(String(init?.body))]);
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    await voiceApi.session('b1', { kind: 'contact', id: 'p1' });
    assert.deepEqual(sent, [['/api/voice/session', { botId: 'b1', about: { kind: 'contact', id: 'p1' }, aboutAsMessage: true }]]);
  } finally { globalThis.fetch = real; }
});
