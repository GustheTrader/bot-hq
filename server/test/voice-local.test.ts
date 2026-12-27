import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// A stand-in for the local speech servers (Kokoro-FastAPI and faster-whisper) that remembers what it was sent.
let seen: { path?: string; auth?: string; body?: string; type?: string } = {};
const speech = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen = { path: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1'), type: req.headers['content-type'] };
    if (req.url === '/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/pcm' }); res.end(Buffer.alloc(4800)); return; }
    if (req.url === '/v1/chat/completions') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] })); return; }
    if (req.url === '/v1/audio/transcriptions') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: ' hello from whisper ' })); return; }
    res.writeHead(404); res.end();
  });
});
await new Promise<void>((r) => speech.listen(0, '127.0.0.1', () => r()));
after(() => speech.close());
const speechUrl = `http://127.0.0.1:${(speech.address() as any).port}/v1`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-local-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'voice.db');
process.env.LIVEKIT_URL = 'wss://voice.example.test/';
process.env.LIVEKIT_API_KEY = 'APIkey';
process.env.LIVEKIT_API_SECRET = 'lk-secret-that-is-long-enough-0123456789';
process.env.LOCAL_TTS_URL = speechUrl;
process.env.LOCAL_STT_URL = speechUrl;
process.env.OLLAMA_CLOUD_URL = speechUrl; // the stand-in answers chat completions too
process.env.OLLAMA_API_KEY = 'ollama-test-key';
process.env.FREE_MODEL = 'free-test-model';

const { db, now } = await import('../src/db.js');
const { voiceApi, voiceAgentApi } = await import('../src/voice.js');
const { kokoroVoice, livekitToken, voiceAgentToken, KOKORO_BY_NAME } = await import('../src/voice-local.js');
const { Hono } = await import('hono');

const user = 'u-local';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, 'l@example.com', 'Lee Caller', now());
db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,voice,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  .run('bot-local', user, 'Sam', '', '', '', 'blob', 'blue', 'personal', 'rex', now(), now());

const app = new Hono<any>();
app.use('/voice/*', async (c, next) => { c.set('user', { id: user, name: 'Lee Caller' }); await next(); });
app.route('/voice', voiceApi);
app.route('/voice-agent', voiceAgentApi);
const json = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

test('every voice keeps its gender on Kokoro (VC-06)', async () => {
  const r = await app.request('/voice/options');
  const { voices } = await r.json() as { voices: { id: string; gender: string }[] };
  assert.ok(voices.length >= 28); // the saved names stay in the list
  for (const v of voices) {
    const k = kokoroVoice(v.id);
    assert.equal(k[1], v.gender === 'female' ? 'f' : 'm', `${v.id} → ${k}`);
    assert.ok(KOKORO_BY_NAME[v.id], `${v.id} has its own mapping`);
  }
  assert.equal(kokoroVoice('af_bella'), 'af_bella'); // a Kokoro id passes through
  assert.equal(kokoroVoice(''), 'af_heart');
  assert.equal(kokoroVoice('unknown-name'), 'af_heart');
});

test('a language Kokoro speaks gets a voice of that language and gender', () => {
  assert.equal(kokoroVoice('luna', 'es-MX'), 'ef_dora');
  assert.equal(kokoroVoice('rex', 'es-ES'), 'em_alex');
  assert.equal(kokoroVoice('rex', 'ja'), 'jm_kumo');
  assert.equal(kokoroVoice('rex', 'pt-BR'), 'pm_alex');
  assert.equal(kokoroVoice('rex', 'de'), 'am_onyx'); // no German Kokoro voice: English
  assert.equal(kokoroVoice('rex', 'auto'), 'am_onyx');
});

test('the LiveKit token is a valid HS256 token for one room, and dispatches the worker', () => {
  const { token, expiresAt } = livekitToken({ room: 'voice-call_x', identity: 'user-u', name: 'Caller', ttlSeconds: 600, agentMetadata: { callId: 'call_x' } });
  const [h, b, sig] = token.split('.');
  assert.deepEqual(decode(h), { alg: 'HS256', typ: 'JWT' });
  assert.equal(sig, crypto.createHmac('sha256', process.env.LIVEKIT_API_SECRET!).update(`${h}.${b}`).digest('base64url'));
  const p = decode(b);
  assert.equal(p.iss, 'APIkey');
  assert.equal(p.sub, 'user-u');
  assert.equal(p.exp, expiresAt);
  assert.deepEqual(p.video, { room: 'voice-call_x', roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
  assert.equal(p.roomConfig.agents[0].agentName, 'bothq-voice');
  assert.deepEqual(JSON.parse(p.roomConfig.agents[0].metadata), { callId: 'call_x' });
});

test('a call is self-hosted when LiveKit is set up (VC-04), and the worker can run it (VC-03)', async () => {
  const r = await json('/voice/session', { botId: 'bot-local' });
  assert.equal(r.status, 200);
  const s = await r.json() as any;
  assert.equal(s.provider, 'local');
  assert.equal(s.websocketUrl, 'wss://voice.example.test');
  assert.equal(s.room, `voice-${s.callId}`);
  assert.equal(s.voice, 'am_onyx'); // the bot's saved "rex"
  const meta = JSON.parse(decode(s.clientSecret.split('.')[1]).roomConfig.agents[0].metadata);
  assert.deepEqual(meta, { callId: s.callId, botId: 'bot-local', token: voiceAgentToken(s.callId) });

  const auth = { authorization: `Bearer ${meta.token}` };
  const cfg = await app.request(`/voice-agent/${s.callId}/config`, { headers: auth });
  assert.equal(cfg.status, 200);
  const c = await cfg.json() as any;
  assert.equal(c.botName, 'Sam');
  assert.equal(c.voice, 'am_onyx');
  assert.equal(c.userName, 'Lee Caller');
  assert.match(c.instructions, /Sam/);
  assert.ok(c.tools.some((t: any) => t.name === 'send_task'));

  const tool = await json(`/voice-agent/${s.callId}/tool`, { name: 'recall_text_messages', args: { count: 3 } }, auth);
  assert.equal(tool.status, 200);
  assert.equal((await tool.json() as any).output, 'No messages yet.');

  // Someone else's token, or another call's, opens nothing.
  assert.equal((await app.request(`/voice-agent/${s.callId}/config`, { headers: { authorization: 'Bearer nope' } })).status, 404);
  assert.equal((await app.request(`/voice-agent/${s.callId}/config`, { headers: { authorization: `Bearer ${voiceAgentToken('call_other')}` } })).status, 404);
  assert.equal((await json(`/voice-agent/${s.callId}/tool`, {}, auth)).status, 400);

  // The worker's turns go to the free model through Bot HQ, held to FREE_MODEL whatever it asks for.
  const llm = await json(`/voice-agent/${s.callId}/llm/chat/completions`, { model: 'gpt-anything', messages: [{ role: 'user', content: 'hello' }] }, auth);
  assert.equal(llm.status, 200);
  assert.equal((await llm.json() as any).choices[0].message.content, 'hi');
  assert.equal(seen.path, '/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer ollama-test-key');
  assert.equal(JSON.parse(seen.body!).model, 'free-test-model');
  assert.equal((await json(`/voice-agent/${s.callId}/llm/chat/completions`, { messages: [] }, { authorization: 'Bearer nope' })).status, 404);

  // Once the call ends, its token stops working.
  assert.equal((await json('/voice/end', { botId: 'bot-local', callId: s.callId, transcript: [] })).status, 200);
  assert.equal((await app.request(`/voice-agent/${s.callId}/config`, { headers: auth })).status, 404);
  assert.equal((await json(`/voice-agent/${s.callId}/llm/chat/completions`, { messages: [] }, auth)).status, 404);
});

test('the voice preview is spoken by Kokoro (VC-05)', async () => {
  const r = await json('/voice/preview', { botId: 'bot-local', codec: 'pcm', language: 'es-MX' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/pcm;rate=24000');
  assert.equal((await r.arrayBuffer()).byteLength, 4800);
  assert.equal(seen.path, '/v1/audio/speech');
  const body = JSON.parse(seen.body!);
  assert.equal(body.model, 'kokoro');
  assert.equal(body.voice, 'em_alex'); // "rex", in Spanish
  assert.equal(body.response_format, 'pcm');
  assert.equal(seen.auth, undefined); // no key unless LOCAL_TTS_KEY is set
});

test('dictation is transcribed by faster-whisper (VC-05)', async () => {
  const fd = new FormData();
  fd.append('language', 'en');
  fd.append('file', new Blob([Buffer.alloc(1000)], { type: 'audio/webm' }), 'dictation.webm');
  const r = await app.request('/voice/stt', { method: 'POST', body: fd });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { text: 'hello from whisper' });
  assert.equal(seen.path, '/v1/audio/transcriptions');
  assert.match(seen.body!, /name="model"\r\n\r\nsmall\r\n/);
  assert.match(seen.body!, /name="language"\r\n\r\nen/);
});

test('the worker reaches its routes without a browser session (they sit before the sign-in check)', async () => {
  (await import('../src/agent/subagents.js')).initSubagents();
  const { api } = await import('../src/routes.js');
  const r = await api.request('/voice-agent/call_none/config', { headers: { authorization: 'Bearer nope' } });
  assert.equal(r.status, 404); // the call check answered, not the sign-in check (401)
  assert.equal((await api.request('/voice/options')).status, 401); // the browser's voice routes still need a session
});

test('LiveKit signaling is proxied at /livekit, to a loopback address only', async () => {
  const { livekitTarget, stripPrefix } = await import('../src/livekit-proxy.js');
  assert.equal(stripPrefix('/livekit/rtc/v1?access_token=x'), '/rtc/v1?access_token=x');
  assert.equal(stripPrefix('/livekit/rtc/validate'), '/rtc/validate');
  assert.equal(stripPrefix('/livekit'), '/');
  assert.equal(stripPrefix('/livekitx/rtc'), null);
  assert.equal(stripPrefix('/api/voice/session'), null);
  assert.equal(stripPrefix('/voice-audio', '/voice-audio'), '/');
  assert.equal(stripPrefix('/voice-audiox', '/voice-audio'), null);
  for (const [raw, ok] of [['http://127.0.0.1:7880', true], ['http://localhost:7880/', true], ['http://10.0.0.5:7880', false], ['https://127.0.0.1:7880', false], ['http://127.0.0.1:7880/x', false], ['', false]] as const) {
    process.env.LIVEKIT_PROXY_TARGET = raw;
    assert.equal(!!livekitTarget(), ok, raw);
  }

  // Plain HTTP (the client's /rtc/validate) reaches the target with the prefix taken off.
  process.env.LIVEKIT_PROXY_TARGET = speechUrl.replace(/\/v1$/, '');
  const { proxyLivekit } = await import('../src/livekit-proxy.js');
  const app2 = new Hono();
  app2.all('/livekit/*', (c) => proxyLivekit(c));
  const r = await app2.request('/livekit/v1/audio/transcriptions', { method: 'POST', body: new FormData() });
  assert.equal(r.status, 200);
  assert.equal(seen.path, '/v1/audio/transcriptions');
  delete process.env.LIVEKIT_PROXY_TARGET;
  assert.equal((await app2.request('/livekit/rtc/validate')).status, 404);
});

test('a bot put on one voice engine uses only that one', async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let xaiStatus = 200;
  globalThis.fetch = (async (url: any, init?: any) => {
    if (!String(url).startsWith('https://api.x.ai/')) return realFetch(url, init);
    asked.push(String(url));
    return xaiStatus === 200 ? Response.json({ value: 'secret', expires_at: 1 }) : new Response('{"error":"used all available credits"}', { status: xaiStatus });
  }) as typeof fetch;
  const engine = (v: string) => db.prepare('UPDATE bots SET voice_engine=? WHERE id=?').run(v, 'bot-local');
  try {
    const { engines } = await (await app.request('/voice/options')).json() as any;
    assert.deepEqual(engines.map((e: any) => [e.id, e.ready]), [['auto', true], ['grok', true], ['ollama', true]]);

    engine('ollama');
    assert.equal((await (await json('/voice/session', { botId: 'bot-local' })).json() as any).provider, 'local');
    assert.equal(asked.length, 0, 'xAI is never asked');

    engine('grok'); // though the self-hosted voice is set up and comes first on Automatic
    const s = await (await json('/voice/session', { botId: 'bot-local' })).json() as any;
    assert.deepEqual([s.provider, s.voice], ['xai', 'rex']);

    xaiStatus = 403;
    const r = await json('/voice/session', { botId: 'bot-local' });
    assert.equal(r.status, 502, 'no silent switch to another engine');
    const e = await r.json() as any;
    assert.deepEqual(e.providersTried, ['xai']);
    assert.match(e.error, /out of credit.*Ollama voice/);
  } finally { globalThis.fetch = realFetch; engine('auto'); }
});

test('Ollama voice says what is missing when LiveKit is not set up', async () => {
  const { voiceUnavailableMessage, isVoiceEngine } = await import('../src/voice.js');
  const url = process.env.LIVEKIT_URL;
  delete process.env.LIVEKIT_URL;
  try {
    db.prepare("UPDATE bots SET voice_engine='ollama' WHERE id='bot-local'").run();
    const r = await json('/voice/session', { botId: 'bot-local' });
    assert.equal(r.status, 502);
    assert.match((await r.json() as any).error, /Ollama voice is not set up on this server/);
  } finally { process.env.LIVEKIT_URL = url; db.prepare("UPDATE bots SET voice_engine='auto' WHERE id='bot-local'").run(); }
  assert.match(voiceUnavailableMessage('ollama', 'local HTTP 500', 'tts'), /did not answer \(local HTTP 500\)/, 'set up but failing is not "not set up"');
  assert.equal(isVoiceEngine('toString'), false);
});

test('a self-hosted call nobody heard goes on with xAI, as the same call', async () => {
  const realFetch = globalThis.fetch;
  let minted = 0;
  globalThis.fetch = (async (url: any, init?: any) => {
    if (!String(url).startsWith('https://api.x.ai/')) return realFetch(url, init);
    minted++;
    return Response.json({ value: 'secret', expires_at: 1 });
  }) as typeof fetch;
  const engine = (v: string) => db.prepare('UPDATE bots SET voice_engine=? WHERE id=?').run(v, 'bot-local');
  const started = () => (db.prepare("SELECT body FROM rows WHERE bot_id='bot-local' AND kind='event'").all() as any[]).filter((r) => JSON.parse(r.body).call?.phase === 'started').length;
  try {
    const first = await (await json('/voice/session', { botId: 'bot-local' })).json() as any;
    assert.deepEqual([first.provider, first.backup, first.audioUrl], ['local', true, undefined]);
    assert.equal(minted, 0, 'xAI is not asked until it is needed');

    const rows = started();
    const landed = [{ taskSeq: 7, outcome: 'done', note: '[work_landed] ok' }];
    db.prepare('UPDATE voice_calls SET tasks=?, landed=? WHERE id=?').run('["look it up"]', JSON.stringify(landed), first.callId);
    const both = await Promise.all([1, 2].map(() => json('/voice/session', { botId: 'bot-local', insteadOf: first.callId })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'asked twice at once, it moves once');
    const next = await both.find((r) => r.status === 200)!.json() as any;
    assert.deepEqual([next.provider, next.callId, next.backup], ['xai', first.callId, false]);
    assert.equal(started(), rows, 'still one call in the chat');
    const kept = db.prepare('SELECT tasks, landed FROM voice_calls WHERE id=?').get(first.callId) as any;
    assert.deepEqual([JSON.parse(kept.tasks), JSON.parse(kept.landed)], [['look it up'], landed], 'its work and results stay with it');
    const worker = await app.request(`/voice-agent/${first.callId}/config`, { headers: { authorization: `Bearer ${voiceAgentToken(first.callId)}` } });
    assert.equal(worker.status, 404, 'a worker that turns up late is not let in');

    assert.equal((await json('/voice/session', { botId: 'bot-local', insteadOf: first.callId })).status, 409, 'only once');
    assert.equal((await json('/voice/session', { botId: 'bot-local', insteadOf: 'call_unknown' })).status, 409);

    engine('ollama');
    const pinned = await (await json('/voice/session', { botId: 'bot-local' })).json() as any;
    assert.equal(pinned.backup, false);
    assert.equal((await json('/voice/session', { botId: 'bot-local', insteadOf: pinned.callId })).status, 409, 'nobody pays for a voice they did not pick');
    assert.equal(minted, 1);
  } finally { globalThis.fetch = realFetch; engine('auto'); }
});

test('with a voice bridge the sound goes through Bot HQ, to a loopback address only', async () => {
  const { bridgeTarget, attachLivekitRelay } = await import('../src/livekit-proxy.js');
  const { WebSocketServer, WebSocket } = await import('ws');
  process.env.VOICE_BRIDGE_TARGET = 'http://10.0.0.5:8898';
  assert.equal(bridgeTarget(), null);
  const bridge = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  bridge.on('connection', (ws, req) => { ws.send(`path ${req.url} cookie ${req.headers.cookie ?? 'none'}`); ws.on('message', (m, binary) => ws.send(m, { binary })); });
  await new Promise((r) => bridge.on('listening', r));
  const hq = http.createServer();
  attachLivekitRelay(hq);
  await new Promise<void>((r) => hq.listen(0, '127.0.0.1', () => r()));
  try {
    process.env.VOICE_BRIDGE_TARGET = `http://127.0.0.1:${(bridge.address() as any).port}`;
    assert.equal((await (await json('/voice/session', { botId: 'bot-local' })).json() as any).audioUrl, '/voice-audio');
    const url = process.env.LIVEKIT_URL;
    process.env.LIVEKIT_URL = 'wss://hq.example.test/livekit';
    assert.equal((await (await json('/voice/session', { botId: 'bot-local' })).json() as any).audioUrl, 'wss://hq.example.test/voice-audio');
    process.env.LIVEKIT_URL = url;
    const ws = new WebSocket(`ws://127.0.0.1:${(hq.address() as any).port}/voice-audio`, { headers: { cookie: 'session=private' } });
    const got: [string, boolean][] = [];
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((r, j) => {
      timer = setTimeout(() => j(new Error('the relay did not answer')), 5000);
      ws.on('error', j);
      ws.on('message', (m: Buffer, binary: boolean) => { got.push([m.toString(), binary]); if (got.length === 1) ws.send(Buffer.from('pcm')); else r(); });
    }).finally(() => clearTimeout(timer));
    ws.terminate();
    assert.deepEqual(got, [['path / cookie none', false], ['pcm', true]]);
  } finally { delete process.env.VOICE_BRIDGE_TARGET; bridge.close(); hq.close(); }
});

test('the greeting reaches the model as a user message: Ollama answers instructions alone with nothing', async () => {
  const { withUserTurn } = await import('../src/voice.js');
  const sys = { role: 'system', content: 'You are Sam.' }, greet = { role: 'system', content: 'Greet Lee.' }, hi = { role: 'user', content: 'hi' };
  const { callId } = await (await json('/voice/session', { botId: 'bot-local' })).json() as any;
  const r = await json(`/voice-agent/${callId}/llm/chat/completions`, { model: 'free', messages: [sys, greet] }, { authorization: `Bearer ${voiceAgentToken(callId)}` });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(seen.body!).messages, [sys, { ...greet, role: 'user' }]);
  for (const messages of [[sys], [sys, hi], [sys, hi, greet], [sys, { role: 'assistant', content: 'Hi' }]]) assert.deepEqual(withUserTurn({ messages }).messages, messages);
});

test('VOICE_PROVIDER=xai-first: calls go to xAI, then self-hosted; dictation stays self-hosted', async () => {
  const { env } = await import('../src/env.js');
  const realFetch = globalThis.fetch, before = env.voiceProvider;
  let xaiStatus = 200;
  const asked: string[] = [];
  globalThis.fetch = (async (url: any, init?: any) => {
    if (!String(url).startsWith('https://api.x.ai/')) return realFetch(url, init);
    asked.push(String(url));
    return xaiStatus === 200 ? Response.json({ value: 'secret', expires_at: 1 }) : new Response('{"error":"out of credit"}', { status: xaiStatus });
  }) as typeof fetch;
  (env as any).voiceProvider = 'xai-first';
  const start = async () => await (await json('/voice/session', { botId: 'bot-local' })).json() as any;
  try {
    assert.deepEqual([(await start()).provider, asked.length], ['xai', 1]);
    xaiStatus = 403;
    const s = await start();
    assert.deepEqual([s.provider, s.backup], ['local', false], 'xAI refused: the free voice, with nothing left to move to');
    asked.length = 0;
    const form = new FormData();
    form.append('file', new Blob([Buffer.alloc(4096)], { type: 'audio/webm' }), 'd.webm');
    assert.equal((await (await app.request('/voice/stt', { method: 'POST', body: form })).json() as any).text, 'hello from whisper');
    assert.equal((await json('/voice/preview', { botId: 'bot-local', codec: 'pcm' })).status, 200);
    assert.deepEqual(asked, [], 'dictation and previews never reach xAI');
  } finally { globalThis.fetch = realFetch; (env as any).voiceProvider = before; }
});
