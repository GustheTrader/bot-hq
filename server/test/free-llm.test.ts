import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// A stand-in for Ollama Cloud that remembers what it was sent.
let seen: { auth?: string; body?: any } = {};
let ollamaDown = 0; // a status to answer with instead, or 0 for a normal answer
const fake = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    if (ollamaDown) { res.writeHead(ollamaDown); res.end('down'); return; }
    seen = { auth: req.headers.authorization, body: JSON.parse(data || '{}') };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
after(() => fake.close());

// A stand-in for the Modal backup.
let modalSeen: { auth?: string; body?: any } = {};
let modalDown = 0;
const modal = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    if (modalDown) { res.writeHead(modalDown); res.end('down'); return; }
    modalSeen = { auth: req.headers.authorization, body: JSON.parse(data || '{}') };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from modal' } }] }));
  });
});
await new Promise<void>((r) => modal.listen(0, '127.0.0.1', () => r()));
after(() => modal.close());

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'free-llm-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.PROVIDER_KEYS_FILE = path.join(tmp, 'provider-keys.json');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.FREE_PROVIDER = 'hq-free';
process.env.FREE_MODEL = 'deepseek-v4-pro:0813';
process.env.OLLAMA_API_KEY = 'OWNEROLLAMAKEY';
const hermes = path.join(tmp, 'hermes');
fs.mkdirSync(hermes);
fs.writeFileSync(path.join(hermes, 'config.yaml'), `providers:\n  modal-deepseek:\n    api: http://127.0.0.1:${(modal.address() as any).port}/v1\n    key_cmd: printf %s MODALKEY\n    default_model: deepseek-v4.1-flash\n`);
process.env.HERMES_HOME_PRIMARY = hermes;
process.env.OLLAMA_CLOUD_URL = `http://127.0.0.1:${(fake.address() as any).port}/v1`;

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { api } = await import('../src/routes.js');
const { mcpToken } = await import('../src/engine.js');
const { hqFreeEntry, keyFromOutput } = await import('../src/free-llm.js');
const { freeModelConfig } = await import('../src/computer-owner.js');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_demo', 'demo@example.com', 'Demo', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_doug', 'usr_demo', 'Doug', now(), now());

const call = (token: string, body: object) => api.request('/free-llm/bot_doug/v1/chat/completions', {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('a bot’s own token gets the free model, with the owner’s key added on the server and the model held', async () => {
  const r = await call(mcpToken('bot_doug'), { model: 'some-expensive-model', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).choices[0].message.content, 'ok');
  assert.equal(seen.auth, 'Bearer OWNERCLOUDKEY'.replace('CLOUD', 'OLLAMA'), 'the owner’s key, added here');
  assert.equal(seen.body.model, 'deepseek-v4-pro:0813', 'held to FREE_MODEL');
});

test('a wrong token, or another bot’s, is refused before anything is sent', async () => {
  seen = {};
  assert.equal((await call('nope', { messages: [] })).status, 401);
  assert.equal((await call(mcpToken('bot_other'), { messages: [] })).status, 401);
  assert.equal(seen.auth, undefined);
});

test('the bot’s settings name Bot HQ and its own token, never the key', () => {
  const e = hqFreeEntry('bot_doug', mcpToken('bot_doug'));
  assert.match(e.api, /\/api\/free-llm\/bot_doug\/v1$/);
  assert.ok(!JSON.stringify(e).includes('OWNEROLLAMAKEY'));
  const cfg: any = freeModelConfig({}, 'hq-free', 'deepseek-v4-pro:0813', e);
  assert.deepEqual(cfg.model, { default: 'deepseek-v4-pro:0813', provider: 'hq-free' });
  assert.equal(cfg.providers['hq-free'].api, e.api);
});

test('when Ollama Cloud fails, the Modal backup answers, with its own key fetched on the server and its own model', async () => {
  ollamaDown = 503; modalSeen = {};
  try {
    const r = await call(mcpToken('bot_doug'), { model: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).choices[0].message.content, 'from modal');
    assert.equal(modalSeen.auth, 'Bearer MODALKEY');
    assert.equal(modalSeen.body.model, 'deepseek-v4.1-flash');
  } finally { ollamaDown = 0; }
});

test('a 429 from Ollama Cloud (busy) also goes to the backup', async () => {
  ollamaDown = 429; modalSeen = {};
  try {
    const r = await call(mcpToken('bot_doug'), { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).choices[0].message.content, 'from modal');
  } finally { ollamaDown = 0; }
});

test('with no Ollama key saved, the backup answers without Ollama being tried', async () => {
  const saved = process.env.OLLAMA_API_KEY;
  delete process.env.OLLAMA_API_KEY;
  seen = {}; modalSeen = {};
  try {
    const r = await call(mcpToken('bot_doug'), { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(seen.auth, undefined, 'Ollama was not called');
    assert.equal(modalSeen.auth, 'Bearer MODALKEY');
  } finally { process.env.OLLAMA_API_KEY = saved; }
});

test('a refused Ollama key goes to the backup too, and Cloudflare answers last, held to its own model', async () => {
  const cloud: { url: string; init: any }[] = [];
  const real = globalThis.fetch;
  process.env.CLOUDFLARE_AI_ACCOUNT_ID = 'acc1'; process.env.CLOUDFLARE_AI_TOKEN = 'CFTOKEN';
  ollamaDown = 401; modalSeen = {};
  try {
    assert.equal(((await (await call(mcpToken('bot_doug'), { messages: [] })).json()) as any).choices[0].message.content, 'from modal');
    modalDown = 500;
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://api.cloudflare.com/')) return real(url, init);
      cloud.push({ url: String(url), init });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'from cloudflare' } }] }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const r = await call(mcpToken('bot_doug'), { model: 'x', messages: [] });
    assert.equal(((await r.json()) as any).choices[0].message.content, 'from cloudflare');
    assert.equal(cloud[0].url, 'https://api.cloudflare.com/client/v4/accounts/acc1/ai/v1/chat/completions');
    assert.equal(cloud[0].init.headers.authorization, 'Bearer CFTOKEN');
    assert.equal(JSON.parse(cloud[0].init.body).model, '@cf/zai-org/glm-4.7-flash');
    ollamaDown = 400;
    assert.equal((await call(mcpToken('bot_doug'), { messages: [] })).status, 400, 'a bad request is the bot’s to fix: no backup');
  } finally { globalThis.fetch = real; ollamaDown = 0; modalDown = 0; delete process.env.CLOUDFLARE_AI_ACCOUNT_ID; delete process.env.CLOUDFLARE_AI_TOKEN; }
});

test('asking whether the open model is set up never runs the backup’s key_cmd', async () => {
  const { openModelReady } = await import('../src/free-llm.js');
  const file = path.join(hermes, 'config.yaml'), was = fs.readFileSync(file, 'utf8'), ran = path.join(tmp, 'ran');
  const key = process.env.OLLAMA_API_KEY;
  delete process.env.OLLAMA_API_KEY;
  try {
    fs.writeFileSync(file, `providers:\n  modal-deepseek:\n    api: http://127.0.0.1:9/v1\n    key_cmd: touch '${ran.replace(/\\/g, '/')}'\n    default_model: m\n`);
    assert.equal(openModelReady(), true);
    fs.writeFileSync(file, 'providers: {}\n');
    assert.equal(openModelReady(), false);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(ran), false);
  } finally { fs.writeFileSync(file, was); process.env.OLLAMA_API_KEY = key; }
});

test('a key_cmd may print the key, or Hermes\u2019 JSON with access_token; anything else is no key', () => {
  assert.equal(keyFromOutput('abc123\n'), 'abc123');
  assert.equal(keyFromOutput('{"access_token":"tok","expires_in":60}'), 'tok');
  assert.equal(keyFromOutput('{"nope":1}'), '');
  assert.equal(keyFromOutput('line one\nline two'), '');
  assert.equal(keyFromOutput(''), '');
});
