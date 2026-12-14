import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Open calls kept in the database (a restart mid-call loses nothing) and results of hand-offs reported from the
// hand-off's own turn. Calls are self-hosted here (LiveKit), so starting one asks no voice vendor.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-calls-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'voice.db');
process.env.LIVEKIT_URL = 'wss://voice.example.test/';
process.env.LIVEKIT_API_KEY = 'APIkey';
process.env.LIVEKIT_API_SECRET = 'lk-secret-that-is-long-enough-0123456789';
process.env.VOICE_PROVIDER = 'local';
// No network in this test: ending a call asks a model for a summary (xAI, else the free model), and the clients
// take fetch when the module loads. Refused here (401: not retried), the summary is skipped and the record is
// written without one.
globalThis.fetch = (async () => new Response('{"error":{"message":"no network in tests"}}', { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch;

const { db, now } = await import('../src/db.js');
const { voiceApi, voiceAgentApi, landedNote, closeStaleCalls } = await import('../src/voice.js');
const { voiceAgentToken } = await import('../src/voice-local.js');
const { hub } = await import('../src/lib/hub.js');
const { appendRow, clearConversation } = await import('../src/store.js');
const { enqueue } = await import('../src/agent/loop.js');
const { Hono } = await import('hono');

const user = 'u-calls';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, 'c@example.com', 'Cam Caller', now());
// bot-t is a team: its turns end before they start, so a hand-off to it ends at once without a text agent.
for (const [id, name, kind] of [['bot-a', 'Ava', 'agent'], ['bot-b', 'Ben', 'agent'], ['bot-t', 'Tia', 'team']]) {
  db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,voice,kind,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, user, name, '', '', '', 'blob', 'blue', 'personal', 'luna', kind, now(), now());
}

const appOf = (voice: typeof voiceApi, agent: typeof voiceAgentApi) => {
  const app = new Hono<any>();
  app.use('/voice/*', async (c, next) => { c.set('user', { id: user, name: 'Cam Caller' }); await next(); });
  app.route('/voice', voice);
  app.route('/voice-agent', agent);
  return app;
};
const app = appOf(voiceApi, voiceAgentApi);
const post = (a: { request: Function }, p: string, body: unknown, headers: Record<string, string> = {}) =>
  a.request(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }) as Promise<Response>;

const startCall = async (botId: string) => {
  const r = await post(app, '/voice/session', { botId });
  assert.equal(r.status, 200);
  return (await r.json() as { callId: string }).callId;
};
const endRows = (botId: string) => (db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='event'").all(botId) as any[])
  .map((r) => JSON.parse(r.body)).filter((b) => b.event === 'voice-call' && b.call?.phase === 'ended');

test('an open call is kept in the database, and a restarted server still runs it', async () => {
  const callId = await startCall('bot-a');
  const row = db.prepare('SELECT bot_id, user_id, agent FROM voice_calls WHERE id=?').get(callId) as any;
  assert.equal(row.bot_id, 'bot-a');
  assert.equal(row.user_id, user);
  assert.ok(JSON.parse(row.agent).instructions.includes('Ava')); // what the self-hosted worker asks for

  // A fresh copy of the module, as after a restart: nothing of the call is left in memory, only in the database.
  const fresh = await import('../src/voice.js?restart');
  const restarted = appOf(fresh.voiceApi, fresh.voiceAgentApi);
  const cfg = await restarted.request(`/voice-agent/${callId}/config`, { headers: { authorization: `Bearer ${voiceAgentToken(callId)}` } });
  assert.equal(cfg.status, 200);
  assert.equal((await cfg.json() as any).botName, 'Ava');

  const ended = await post(restarted, '/voice/end', { botId: 'bot-a', callId, transcript: [{ role: 'user', text: 'hello' }] });
  const out = await ended.json() as any;
  assert.equal(out.ok, true);
  assert.equal(out.duplicate, undefined); // before, a restart forgot the call and this was "duplicate", with no record
  assert.equal(endRows('bot-a').filter((b) => b.call.id === callId).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM voice_calls WHERE id=?').get(callId).n, 0);
});

test('only the first hang-up writes the call record (the unload beacon can arrive too)', async () => {
  const callId = await startCall('bot-a');
  const [a, b] = await Promise.all([
    post(app, '/voice/end', { botId: 'bot-a', callId }).then((r) => r.json()),
    post(app, '/voice/end', { botId: 'bot-a', callId }).then((r) => r.json()),
  ]) as any[];
  assert.equal([a, b].filter((x) => x.duplicate).length, 1);
  assert.equal(endRows('bot-a').filter((r) => r.call.id === callId).length, 1);
});

test("another bot's call id neither records tasks nor hears results", async () => {
  const callId = await startCall('bot-a');
  const heard: any[] = [];
  const off = hub.subscribe(user, (ev) => { if (ev.type === 'voice-landed') heard.push(ev); });
  try {
    await post(app, '/voice/tool', { botId: 'bot-t', callId, name: 'send_task', args: { request: 'not for this call' } });
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(heard, []);
    assert.deepEqual(JSON.parse((db.prepare('SELECT tasks FROM voice_calls WHERE id=?').get(callId) as any).tasks), []);
  } finally { off(); await post(app, '/voice/end', { botId: 'bot-a', callId }); }
});

test("a hand-off's result comes from its own turn, as a voice-landed event for that call", async () => {
  const callId = await startCall('bot-t');
  const landed = new Promise<any>((resolve, reject) => {
    const off = hub.subscribe(user, (ev) => { if (ev.type === 'voice-landed' && ev.callId === callId) { off(); resolve(ev); } });
    setTimeout(() => { off(); reject(new Error('no voice-landed event')); }, 10_000).unref();
  });
  const r = await post(app, '/voice/tool', { botId: 'bot-t', callId, name: 'send_task', args: { request: 'Check my inbox' } });
  const { taskSeq } = await r.json() as { taskSeq: number };
  const ev = await landed;
  assert.equal(ev.botId, 'bot-t');
  assert.equal(ev.taskSeq, taskSeq);
  assert.equal(ev.outcome, 'failed'); // the turn did not run
  assert.match(ev.note, /did not finish/);
  assert.match(ev.note, /Check my inbox/);
  assert.deepEqual(JSON.parse((db.prepare('SELECT tasks FROM voice_calls WHERE id=?').get(callId) as any).tasks), ['Check my inbox']);

  // Kept on the call as well: a browser whose event stream was down when it was sent asks for it on reconnect.
  const kept = await app.request(`/voice/landed?botId=bot-t&callId=${callId}`);
  assert.deepEqual((await kept.json() as any).landed, [{ taskSeq, outcome: 'failed', note: ev.note }]);
  const other = await app.request(`/voice/landed?botId=bot-a&callId=${callId}`); // not this bot's call
  assert.deepEqual((await other.json() as any).landed, []);
  await post(app, '/voice/end', { botId: 'bot-t', callId });
});

test('after "New chat", a hand-off still reads its request from the chat it was written to', async () => {
  const callId = await startCall('bot-t');
  const asked = appendRow('bot-t', 'message', { type: 'message', role: 'user', text: 'Water the plants' });
  clearConversation('bot-t'); // row numbers start again at 1
  let reused: any;
  while (!reused || reused.seq < asked.seq) reused = appendRow('bot-t', 'message', { type: 'message', role: 'user', text: 'Something newer' });
  assert.equal(reused.seq, asked.seq); // the same number, in the new chat

  const landed = new Promise<any>((resolve, reject) => {
    const off = hub.subscribe(user, (ev) => { if (ev.type === 'voice-landed' && ev.callId === callId) { off(); resolve(ev); } });
    setTimeout(() => { off(); reject(new Error('no voice-landed event')); }, 10_000).unref();
  });
  enqueue('bot-t', { type: 'user', text: 'fallback', voice: { callId, taskSeq: asked.seq, generation: asked.generation } });
  const ev = await landed;
  assert.match(ev.note, /Water the plants/);
  assert.doesNotMatch(ev.note, /Something newer/);
  await post(app, '/voice/end', { botId: 'bot-t', callId });
});

test('the note says how the work ended, with its own replies', () => {
  const done = landedNote('Book a table', { outcome: 'completed', replies: ['Booked for 7pm.'] }, ['Send the confirmation email']);
  assert.match(done, /just finished/);
  assert.match(done, /Booked for 7pm\./);
  assert.match(done, /Still waiting on the user in the chat: Send the confirmation email/);
  assert.match(landedNote('x', { outcome: 'completed', replies: [] }), /without a written reply/);
  assert.match(landedNote('x', { outcome: 'needs_input', replies: ['Which day?'] }), /needs the user's answer[\s\S]*Which day\?/);
  assert.match(landedNote('x', { outcome: 'stopped', replies: [] }), /was stopped/);
  assert.match(landedNote('x', { outcome: 'removed', replies: [] }), /taken off your queue/);
  assert.match(landedNote('x', { outcome: 'failed', replies: [], error: 'engine down' }), /did not finish: engine down/);
});

test('calls left open for hours are closed, once', async () => {
  const callId = await startCall('bot-b');
  db.prepare('UPDATE voice_calls SET started_at=? WHERE id=?').run(now() - 3 * 3600_000, callId);
  assert.equal(closeStaleCalls(), 1);
  assert.equal(closeStaleCalls(), 0);
  assert.equal(endRows('bot-b').filter((b) => b.call.id === callId).length, 1);
});
