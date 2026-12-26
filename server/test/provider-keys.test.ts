import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import YAML from 'yaml';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'keys.db');
process.env.PROVIDER_KEYS_FILE = path.join(tmp, 'provider-keys.json');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, 'primary');

// A stand-in for Cheaper Inference's MCP server that records what reaches it.
const reached: any[] = [];
let refusal: string | null = null; // when set, the stand-in turns the handshake down with this message
const remote = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    if (req.headers.authorization !== 'Bearer ci_live_testkey123') { res.writeHead(401); return res.end(); }
    const m = JSON.parse(raw);
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    if (m.method === 'tools/call') reached.push(m.params);
    if (m.method === 'initialize' && refusal) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: refusal } }));
    }
    const result = m.method === 'tools/list' ? { tools: [{ name: 'list_models' }] } : m.method === 'tools/call' ? { content: [{ type: 'text', text: 'from cheaper' }] } : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
});
await new Promise<void>((r) => remote.listen(0, '127.0.0.1', () => r()));
after(() => { remote.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows keeps the open database file */ } });
process.env.CHEAPER_INFERENCE_MCP_URL = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`;

// A stand-in for Modal's gateway.
let modalList: any[] = [{ id: 'ws--ep-minimax-m4-server.us-west.modal.direct', max_model_len: 1000000 }, { id: 'ws--ep-deepseek-v4-1-flash-server.us-west.modal.direct' }, { id: 'ws--ep-other-server.us-west.modal.direct' }];
const modal = http.createServer((req, res) => {
  const ok = req.headers.authorization === 'Bearer wk-good.ws-secret' && req.url === '/v1/models';
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { data: modalList } : {}));
});
await new Promise<void>((r) => modal.listen(0, '127.0.0.1', () => r()));
after(() => { modal.close(); });
process.env.MODAL_INFERENCE_URL = `http://127.0.0.1:${(modal.address() as AddressInfo).port}/v1`;

const { db, now } = await import('../src/db.js');
const K = await import('../src/provider-keys.js');
const { mcpApi } = await import('../src/mcp.js');
const { mcpToken, writeKeys } = await import('../src/engine.js');
const { configApi } = await import('../src/routes-config.js');
const { resolveApproval } = await import('../src/agent/loop.js');
const { Hono } = await import('hono');

const user = 'u-keys';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, 'k@example.com', user, now());
db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  .run('bot-keys', user, 'Gus', '', '', '', 'blob', 'blue', 'personal', 1, now(), now());
db.prepare("UPDATE bots SET engine='primary' WHERE id='bot-keys'").run();

// Every top-level await sits above the first test(). An await between tests lets the runner treat the file as
// finished and run after() (which deletes tmp) before the later tests exist; that broke this file on Node 22.
const { createSession } = await import('../src/lib/auth.js');
for (const id of ['u-member', 'u-stranger']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run('u-member', user, now());
const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookies: Record<string, string> = {};
for (const id of [user, 'u-member', 'u-stranger']) cookies[id] = (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const as = (id: string, url: string, init: RequestInit = {}) => configApi.request(url, { ...init, headers: { cookie: cookies[id] } });

test('a key must be one plain token', () => {
  assert.equal(K.cleanKey('  sk-abc_123.XYZ  '), 'sk-abc_123.XYZ');
  for (const bad of ['', 'short', 'two words here', 'abc\nEVIL=1234567', 'abc"def"ghijk', 'abc$HOME12345', 'abc#12345678', 'x'.repeat(600), 7, null]) assert.throws(() => K.cleanKey(bad), K.KeyError, String(bad));
});

test('a .env patch changes only its own lines', () => {
  const before = '# mine\nOTHER=1\nexport XAI_API_KEY="old"\n';
  assert.equal(K.patchEnv(before, { XAI_API_KEY: 'newkey' }), '# mine\nOTHER=1\nXAI_API_KEY=newkey\n');
  assert.equal(K.patchEnv('A=1\n', { XAI_API_KEY: 'newkey' }), 'A=1\nXAI_API_KEY=newkey\n');
  assert.equal(K.patchEnv('A=1\nXAI_API_KEY=ours\n', { XAI_API_KEY: null }, 'ours'), 'A=1\n');
  assert.equal(K.patchEnv('XAI_API_KEY=by-hand\n', { XAI_API_KEY: null }, 'ours'), 'XAI_API_KEY=by-hand\n', 'a value put there by hand stays');
});

test('the config gains and loses Cheaper Inference without disturbing the rest', () => {
  const before = '# keep this comment\nmodel:\n  default: grok\ncustom_providers:\n  - name: mine\n    base_url: http://x\nmcp_servers:\n  hq:\n    url: http://h\n';
  const on = K.patchConfig(before, 'bot-1', 'tok', true);
  assert.match(on, /# keep this comment/);
  const y = YAML.parse(on);
  assert.deepEqual(y.custom_providers.map((p: any) => p.name), ['mine', 'cheaper-inference']);
  assert.equal(y.custom_providers[1].key_env, 'CHEAPER_INFERENCE_API_KEY');
  assert.match(y.mcp_servers['cheaper-inference'].url, /\/mcp\/bot-1\/cheaper-inference$/);
  assert.equal(y.mcp_servers.hq.url, 'http://h');
  assert.equal(K.patchConfig(on, 'bot-1', 'tok', true), on, 'applying twice changes nothing');
  const off = YAML.parse(K.patchConfig(on, 'bot-1', 'tok', false));
  assert.deepEqual(off, YAML.parse(before));
  const own = 'mcp_servers:\n  cheaper-inference:\n    url: https://api.cheaperinference.com/mcp\n';
  assert.equal(K.patchConfig(own, 'bot-1', 'tok', false), own, 'an entry added by hand stays');
});

test('writing keys backs up the primary agent’s files once and changes only our lines', () => {
  const home = path.join(tmp, 'primary');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), '# hand written\nmodel:\n  default: grok\n');
  fs.writeFileSync(path.join(home, '.env'), 'API_SERVER_KEY=abc\n');
  writeKeys(null, { OPENROUTER_API_KEY: 'or-key-123456' }, null);
  assert.equal(fs.readFileSync(path.join(home, '.env'), 'utf8'), 'API_SERVER_KEY=abc\nOPENROUTER_API_KEY=or-key-123456\n');
  assert.equal(fs.readFileSync(path.join(home, '.env.pre-bothq-keys'), 'utf8'), 'API_SERVER_KEY=abc\n');
  assert.equal(fs.readFileSync(path.join(home, 'config.yaml'), 'utf8'), '# hand written\nmodel:\n  default: grok\n');
});


test('only the computer’s owner manages keys, and a saved key never comes back', async () => {
  for (const other of ['u-member', 'u-stranger']) {
    assert.deepEqual(await (await as(other, '/computer/provider-keys')).json(), { providers: [], manage: false });
    assert.equal((await as(other, '/computer/provider-keys/xai', { method: 'PUT', body: JSON.stringify({ key: 'xai-123456789' }) })).status, 403);
    assert.equal((await as(other, '/computer/provider-keys/xai', { method: 'DELETE' })).status, 403);
  }
  assert.equal((await configApi.request('/computer/provider-keys')).status, 401);
  const saved = await as(user, '/computer/provider-keys/cheaper-inference', { method: 'PUT', body: JSON.stringify({ key: 'ci_live_testkey123' }) });
  assert.equal(saved.status, 200);
  const text = await saved.text();
  assert.doesNotMatch(text, /ci_live_testkey123/);
  assert.equal(JSON.parse(text).providers.find((p: any) => p.id === 'cheaper-inference').saved, true);
  assert.doesNotMatch(await (await as(user, '/computer/provider-keys')).text(), /ci_live_testkey123/);
  assert.match(fs.readFileSync(path.join(tmp, 'primary', '.env'), 'utf8'), /CHEAPER_INFERENCE_API_KEY=ci_live_testkey123/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(process.env.PROVIDER_KEYS_FILE!).mode & 0o077, 0);
  assert.equal((await as(user, '/computer/provider-keys/nope', { method: 'PUT', body: '{}' })).status, 404);
});

const app = new Hono();
app.route('/mcp', mcpApi);
const rpc = (method: string, params: any, token = mcpToken('bot-keys')) => app.request('/mcp/bot-keys/cheaper-inference', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });

test('Cheaper Inference tools go through Bot HQ and ask before running', async () => {
  assert.equal((await rpc('tools/list', {}, 'wrong')).status, 401);
  assert.deepEqual((await (await rpc('tools/list', {})).json() as any).result.tools, [{ name: 'list_models' }]);
  const call = rpc('tools/call', { name: 'list_models', arguments: { q: 'x' } });
  let approval: any;
  for (let i = 0; i < 100 && !approval; i++) {
    approval = db.prepare("SELECT id, tool FROM approvals WHERE status='pending'").get();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(approval.tool, 'CHEAPER_list_models');
  assert.equal(reached.length, 0, 'nothing runs before a yes');
  resolveApproval(user, approval.id, 'allow');
  assert.equal(((await (await call).json()) as any).result.content[0].text, 'from cheaper');
  assert.deepEqual(reached, [{ name: 'list_models', arguments: { q: 'x' } }]);
});

test('“Always allow” covers lookups, never a tool that can spend', async () => {
  for (const tool of ['get_balance', 'prompt_studio_optimize_prompt']) db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(user, `CHEAPER_${tool}`);
  const before = reached.length;
  await rpc('tools/call', { name: 'get_balance', arguments: {} });
  assert.equal(reached.length, before + 1, 'a lookup runs');
  const spend = rpc('tools/call', { name: 'prompt_studio_optimize_prompt', arguments: {} });
  let approval: any;
  for (let i = 0; i < 100 && !approval; i++) {
    approval = db.prepare("SELECT id FROM approvals WHERE status='pending'").get();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(approval, 'still asks');
  assert.equal(reached.length, before + 1);
  resolveApproval(user, approval.id, 'deny');
  await spend;
  assert.equal(reached.length, before + 1);
});

test('a refused connection tells the bot why, and sends no tool call', async () => {
  db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(user, 'CHEAPER_get_balance');
  const before = reached.length;
  refusal = 'this account is paused';
  try {
    const call = (await (await rpc('tools/call', { name: 'get_balance', arguments: {} })).json()) as any;
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /this account is paused/);
    const list = (await (await rpc('tools/list', {})).json()) as any;
    assert.match(list.error.message, /this account is paused/);
    assert.equal(reached.length, before);
  } finally { refusal = null; }
});

test('a removed key is remembered, and an unreadable store is never overwritten', () => {
  K.storeKey('xai', 'xai-123456789');
  const withKey = K.keysStamp();
  K.storeKey('xai', null);
  assert.equal(K.savedKeys().xai, undefined);
  assert.ok(K.decidedEnv().has('XAI_API_KEY'));
  assert.notEqual(K.keysStamp(), withKey);
  const file = process.env.PROVIDER_KEYS_FILE!;
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{ broken');
  assert.throws(() => K.storeKey('openai', 'sk-123456789'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  fs.writeFileSync(file, good);
});

test('with no saved key there is no pass-through', async () => {
  K.storeKey('cheaper-inference', null);
  assert.equal((await rpc('tools/list', {})).status, 503);
});

test('a Modal token is checked, then its models reach the agent’s config', async () => {
  const put = (key: string) => as(user, '/computer/provider-keys/modal', { method: 'PUT', body: JSON.stringify({ key }) });
  const file = path.join(tmp, 'primary', 'config.yaml');
  const before = fs.readFileSync(file, 'utf8');
  for (const [key, why] of [['ws-only-the-secret', /joined by a period/], ['wk-bad.ws-secret', /refused/]] as const) {
    const r = await put(key);
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as any).error, why);
  }
  const all = modalList;
  modalList = [];
  assert.match(((await (await put('wk-good.ws-secret')).json()) as any).error, /any Model API yet/);
  assert.equal(K.savedKeys().modal, undefined, 'a token that fails the check is not saved');
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  modalList = all.slice(0, 1);
  const saved = await put('wk-good.ws-secret');
  assert.equal(saved.status, 200);
  assert.doesNotMatch(await saved.text(), /ws-secret/);
  modalList = all;
  assert.equal((await put('wk-good.ws-secret')).status, 200);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /ws-secret/, 'the token stays in .env');
  assert.match(fs.readFileSync(path.join(tmp, 'primary', '.env'), 'utf8'), /MODAL_PROXY_TOKEN=wk-good\.ws-secret/);
  const entries = YAML.parse(text).custom_providers.filter((p: any) => p.name === 'modal');
  assert.equal(entries.length, 1, 'saving again updates the entry');
  assert.deepEqual(entries[0].models, { [all[0].id]: { context_length: 1000000 }, [all[1].id]: { context_length: 1000000 }, [all[2].id]: {} });
  assert.equal(K.patchConfig(text, 'primary', mcpToken('primary')), text, 'applying twice changes nothing');

  // Another account's bot never gets it, and an entry pointing elsewhere is left alone.
  assert.equal(K.patchConfig('model:\n  default: x\n', 'b', 't', false), 'model:\n  default: x\n');
  const own = 'custom_providers:\n  - name: modal\n    base_url: https://mine.example/v1\n';
  assert.equal(K.patchConfig(own, 'b', 't'), own);

  assert.equal((await as(user, '/computer/provider-keys/modal', { method: 'DELETE' })).status, 200);
  assert.ok(!(YAML.parse(fs.readFileSync(file, 'utf8')).custom_providers ?? []).some((p: any) => p.name === 'modal'));
});
