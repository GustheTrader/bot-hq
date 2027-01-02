import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'account-keys-test-'));
const ownerHome = path.join(tmp, 'owner');
fs.mkdirSync(ownerHome, { recursive: true });
process.env.HOME = ownerHome;
process.env.CLAUDE_CONFIG_DIR = path.join(ownerHome, '.claude');
process.env.CODEX_HOME = path.join(ownerHome, '.codex');
process.env.HERMES_HOME_PRIMARY = path.join(ownerHome, '.hermes');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.PROVIDER_KEYS_FILE = path.join(tmp, 'provider-keys.json');
// The owner's key in the server's environment: no other account's harness may ever get it.
process.env.XAI_API_KEY = 'OWNERXAIKEY'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
delete process.env.OPENROUTER_API_KEY; delete process.env.DEEPSEEK_API_KEY; delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ALLOWED_EMAILS = '';
// The DeepSeek Harness offered on this test server, whatever the machine running the tests hides.
process.env.HIDDEN_HARNESSES = '';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const K = await import('../src/account-keys.js');
const M = await import('../src/user-models.js');
const { harnessRefusalFor } = await import('../src/harness.js');
const { api } = await import('../src/routes.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const bot = (id: string, userId: string, engine: string | null) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, id, now(), now());
  if (engine) db.prepare('UPDATE bots SET engine=? WHERE id=?').run(engine, id);
};
user('usr_owner'); bot('bot_thoth', 'usr_owner', 'primary');
user('usr_out'); bot('bot_out', 'usr_out', 'managed');

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookieFor = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const write = (file: string, v: object) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };

test('with nothing of its own, an account runs only Hermes and OpenCode’s free models', () => {
  for (const h of ['claude-code', 'codex', 'pi', 'deepseek'] as const) assert.match(harnessRefusalFor('usr_out', h) ?? '', /model plan of your own/, h);
  assert.equal(harnessRefusalFor('usr_out', 'opencode'), null);
  assert.equal(harnessRefusalFor('usr_out', 'hermes'), null);
  assert.match(harnessRefusalFor('usr_out', 'deepseek') ?? '', /DeepSeek, OpenRouter or Ollama Cloud API key/);
  for (const h of ['claude-code', 'codex', 'pi', 'opencode', 'deepseek'] as const) assert.equal(harnessRefusalFor('usr_owner', h), null, `the owner runs ${h}`);
});

test('its own keys open the harnesses that read them, and only those', () => {
  K.setAccountKey('usr_out', 'openrouter', 'sk-or-ACCOUNTKEY1');
  assert.equal(harnessRefusalFor('usr_out', 'pi'), null);
  assert.equal(harnessRefusalFor('usr_out', 'deepseek'), null);
  assert.match(harnessRefusalFor('usr_out', 'codex') ?? '', /OpenAI API key/, 'OpenRouter is not an OpenAI key');
  K.setAccountKey('usr_out', 'openai', 'sk-ACCOUNTOPENAI');
  assert.equal(harnessRefusalFor('usr_out', 'codex'), null);
  assert.match(harnessRefusalFor('usr_out', 'claude-code') ?? '', /Anthropic API key/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(tmp, 'accounts', 'usr_out', 'models', 'keys.json')).mode & 0o777, 0o600, 'a private file');
  assert.throws(() => K.setAccountKey('usr_out', 'anthropic', 'not a key with spaces'), /doesn’t look like an API key/);
});

test('a harness gets the account’s own keys and never the owner’s; a subscription comes before a key', () => {
  const pi = K.harnessKeyEnv('usr_out', 'pi', { claude: false, codex: false });
  assert.equal(pi.OPENROUTER_API_KEY, 'sk-or-ACCOUNTKEY1');
  assert.equal(pi.OPENAI_API_KEY, 'sk-ACCOUNTOPENAI');
  assert.equal(pi.XAI_API_KEY, undefined, 'the owner’s xAI key stays the owner’s');
  assert.deepEqual(K.harnessKeyEnv('usr_out', 'codex', { claude: false, codex: false }), { OPENAI_API_KEY: 'sk-ACCOUNTOPENAI' }, 'Codex gets only its own provider’s key');
  assert.deepEqual(K.harnessKeyEnv('usr_out', 'codex', { claude: false, codex: true }), {}, 'signed in to ChatGPT: no key, so nothing is billed to it by surprise');
  assert.deepEqual(K.harnessKeyEnv(null, 'claude-code', { claude: true, codex: true }), {}, 'the owner’s Claude Code keeps its sign-in');
  assert.equal(K.harnessKeyEnv(null, 'pi', { claude: true, codex: true }).XAI_API_KEY, 'OWNERXAIKEY', 'the owner’s Pi reads the computer’s keys');
  assert.equal(K.harnessKeyEnv(null, 'pi', { claude: true, codex: true }).OPENROUTER_API_KEY, undefined, 'and never an account’s');
  const oc = K.harnessKeyEnv('usr_out', 'opencode', { claude: false, codex: false });
  assert.equal(oc.OPENROUTER_API_KEY, 'sk-or-ACCOUNTKEY1', 'OpenCode gets the account’s keys for its paid models');
  assert.equal(oc.OPENAI_API_KEY, 'sk-ACCOUNTOPENAI');
  assert.deepEqual(K.harnessKeyEnv('usr_out', 'deepseek', { claude: false, codex: false }), { OPENROUTER_API_KEY: 'sk-or-ACCOUNTKEY1' }, 'the DeepSeek Harness gets only the keys it reads, not the OpenAI one');
});

test('a key file that can’t be read is never written over, so no other key is lost', () => {
  const f = path.join(tmp, 'accounts', 'usr_out', 'models', 'keys.json');
  const before = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, '{ not json');
  assert.throws(() => K.setAccountKey('usr_out', 'gemini', 'AIzaSyGEMINIKEY'));
  assert.equal(fs.readFileSync(f, 'utf8'), '{ not json', 'left as it was');
  assert.deepEqual(K.accountKeys('usr_out'), {}, 'a harness simply runs without keys meanwhile');
  fs.writeFileSync(f, before);
});

test('a Claude sign-in still opens Claude Code without a key', () => {
  assert.match(harnessRefusalFor('usr_out', 'claude-code') ?? '', /Sign in to your own Claude/);
  write(M.signInFile('usr_out', 'claude'), { claudeAiOauth: { accessToken: 'MINE', subscriptionType: 'pro' } });
  assert.equal(harnessRefusalFor('usr_out', 'claude-code'), null);
});

test('the routes: an account lists and changes its own keys, never seeing one; the owner is pointed to the computer’s', async () => {
  const out = await cookieFor('usr_out'), owner = await cookieFor('usr_owner');
  const mine = (await (await api.request('/me/keys', { headers: { cookie: out } })).json()) as any;
  assert.equal(mine.computer, false);
  assert.equal(mine.manage, true);
  assert.equal(mine.deepseek, true, 'the DeepSeek Harness is offered on this server');
  assert.deepEqual(mine.keys.filter((k: any) => k.saved).map((k: any) => k.id), ['openai', 'openrouter']);
  assert.doesNotMatch(JSON.stringify(mine), /ACCOUNT/, 'no key goes back to the browser');

  const saved = await api.request('/me/keys/deepseek', { method: 'PUT', headers: { cookie: out, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'sk-DEEPSEEKACCOUNT' }) });
  assert.equal(saved.status, 200);
  assert.doesNotMatch(await saved.text(), /DEEPSEEKACCOUNT/);
  assert.equal(K.accountKeys('usr_out').deepseek, 'sk-DEEPSEEKACCOUNT');
  assert.equal(K.harnessKeyEnv('usr_out', 'deepseek', { claude: false, codex: false }).DEEPSEEK_API_KEY, 'sk-DEEPSEEKACCOUNT', 'and the DeepSeek Harness gets it at once');
  assert.equal((await api.request('/me/keys/deepseek', { method: 'PUT', headers: { cookie: out, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'bad key' }) })).status, 400);
  assert.equal((await api.request('/me/keys/nope', { method: 'PUT', headers: { cookie: out, 'content-type': 'application/json' }, body: '{}' })).status, 400);
  assert.equal((await api.request('/me/keys/deepseek', { method: 'DELETE', headers: { cookie: out } })).status, 200);
  assert.equal(K.accountKeys('usr_out').deepseek, undefined);

  const theirs = (await (await api.request('/me/keys', { headers: { cookie: owner } })).json()) as any;
  assert.deepEqual(theirs, { computer: true, manage: false, deepseek: true, keys: [] });
  assert.equal((await api.request('/me/keys/openai', { method: 'PUT', headers: { cookie: owner, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'sk-OWNERTRIES' }) })).status, 409);
  assert.equal(K.accountKeys('usr_owner').openai, undefined);
});
