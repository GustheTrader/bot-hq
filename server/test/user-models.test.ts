import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'user-models-test-'));
const ownerHome = path.join(tmp, 'owner');
fs.mkdirSync(path.join(ownerHome, '.claude'), { recursive: true });
fs.mkdirSync(path.join(ownerHome, '.codex'), { recursive: true });
fs.writeFileSync(path.join(ownerHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'OWNER', subscriptionType: 'max' } }));
fs.writeFileSync(path.join(ownerHome, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'OWNER' } }));
process.env.HOME = ownerHome;
process.env.CLAUDE_CONFIG_DIR = path.join(ownerHome, '.claude');
process.env.CODEX_HOME = path.join(ownerHome, '.codex');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ALLOWED_EMAILS = '';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const M = await import('../src/user-models.js');
const { botEnvDirs, harnessRefusalFor } = await import('../src/harness.js');
const { api } = await import('../src/routes.js');
const { configApi } = await import('../src/routes-config.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const bot = (id: string, userId: string, engine: string | null) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, id, now(), now());
  if (engine) db.prepare('UPDATE bots SET engine=? WHERE id=?').run(engine, id);
};
user('usr_owner'); bot('bot_thoth', 'usr_owner', 'primary');
user('usr_out'); bot('bot_out', 'usr_out', 'managed');

const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`;
const write = (file: string, v: object) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };
const real = (p: string) => fs.realpathSync(p);

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookieFor = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];

test('a new account is signed in to none of its own plans, and none of the owner’s count', () => {
  assert.deepEqual(M.status('usr_out').map((m) => [m.provider, m.signedIn, m.plan, m.pending]), [['claude', false, null, null], ['codex', false, null, null], ['grok', false, null, null]]);
});

test('its own sign-ins are read from its own folder, plan names only', () => {
  write(M.signInFile('usr_out', 'claude'), { claudeAiOauth: { accessToken: 'MINE', subscriptionType: 'pro' } });
  write(M.signInFile('usr_out', 'codex'), { tokens: { access_token: 'MINE', id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) } });
  write(M.signInFile('usr_out', 'grok'), { version: 1, credential_pool: { 'xai-oauth': [{ id: 'a' }] } });
  assert.deepEqual(M.status('usr_out').map((m) => [m.provider, m.signedIn, m.plan]), [['claude', true, 'Pro'], ['codex', true, 'Plus'], ['grok', true, null]]);
  assert.doesNotMatch(JSON.stringify(M.status('usr_out')), /MINE/);
});

test('with its own Claude or ChatGPT sign-in an account may run Claude Code or Codex; without, it stays on Hermes', () => {
  assert.equal(harnessRefusalFor('usr_out', 'claude-code'), null);
  assert.equal(harnessRefusalFor('usr_out', 'codex'), null);
  assert.match(harnessRefusalFor('usr_out', 'pi') ?? '', /owner’s subscription/);
  M.signOut('usr_out', 'codex');
  assert.match(harnessRefusalFor('usr_out', 'codex') ?? '', /Sign in to your own ChatGPT/);
  assert.equal(harnessRefusalFor('usr_owner', 'codex'), null, 'the owner uses the computer’s sign-ins');
});

test('its harness bots link to its own Claude sign-in, never the owner’s', () => {
  const d = botEnvDirs('bot_out');
  assert.equal(real(path.join(d.CLAUDE_CONFIG_DIR, '.credentials.json')), real(M.signInFile('usr_out', 'claude')));
  assert.equal(fs.existsSync(path.join(d.CODEX_HOME, 'auth.json')), false, 'signed out of ChatGPT: no Codex sign-in at all');
  write(M.signInFile('usr_out', 'codex'), { tokens: { access_token: 'MINE2' } });
  botEnvDirs('bot_out');
  assert.equal(real(path.join(d.CODEX_HOME, 'auth.json')), real(M.signInFile('usr_out', 'codex')));
});

test('its Hermes engine gets its own Grok sign-in and Claude/Codex folders', () => {
  const engine = path.join(tmp, 'engine'), home = path.join(engine, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(engine, 'auth.json'), '{"version":1}');
  M.linkEngineSignIns(engine, home, 'usr_out');
  assert.equal(real(path.join(engine, 'auth.json')), real(M.signInFile('usr_out', 'grok')));
  assert.ok(fs.existsSync(path.join(engine, 'auth.json.before-grok')), 'the file that was there is kept aside');
  assert.equal(real(path.join(home, '.claude')), real(M.claudeDir('usr_out')));
  assert.equal(real(path.join(home, '.codex')), real(M.codexDir('usr_out')));
});

test('the routes: an outside account sees its own sign-ins, not the computer’s plans; the owner keeps the computer’s', async () => {
  const out = await cookieFor('usr_out'), owner = await cookieFor('usr_owner');
  const mine = (await (await api.request('/me/models', { headers: { cookie: out } })).json()) as any;
  assert.equal(mine.computer, false);
  assert.deepEqual(mine.models.map((m: any) => m.provider), ['claude', 'codex', 'grok']);
  assert.deepEqual(await (await api.request('/me/models', { headers: { cookie: owner } })).json(), { computer: true, models: [] });
  assert.equal((await api.request('/me/models/claude/start', { method: 'POST', headers: { cookie: owner } })).status, 409);
  assert.equal((await api.request('/me/models/nope/start', { method: 'POST', headers: { cookie: out } })).status, 400);
  const subs = (await (await configApi.request('/computer/subscriptions', { headers: { cookie: out } })).json()) as any;
  assert.deepEqual(subs.subscriptions, [], 'the owner’s plans stay private');
  assert.equal(subs.own, true);
  const ownerSubs = (await (await configApi.request('/computer/subscriptions', { headers: { cookie: owner } })).json()) as any;
  assert.equal(ownerSubs.own, undefined);
  assert.equal(ownerSubs.subscriptions.find((s: any) => s.id === 'anthropic')?.plan, 'Max', 'the owner still sees the computer’s plans');
  const gone = (await (await api.request('/me/models/grok', { method: 'DELETE', headers: { cookie: out } })).json()) as any;
  assert.equal(gone.models.find((m: any) => m.provider === 'grok').signedIn, false);
  assert.equal(fs.existsSync(M.signInFile('usr_out', 'grok')), false);
});

test('a sign-in change tells the engines, and disconnecting GitHub keeps the model sign-ins', async () => {
  const seen: string[] = [];
  M.onSignInChange((u) => seen.push(u));
  write(M.signInFile('usr_out', 'codex'), { tokens: { access_token: 'MINE3' } });
  M.signOut('usr_out', 'codex');
  assert.deepEqual(seen, ['usr_out']);

  const G = await import('../src/github-backup.js');
  G.setRunnerForTests(async () => ({ code: 0, stdout: '', stderr: '' }));
  fs.mkdirSync(G.ghDir('usr_out'), { recursive: true });
  fs.mkdirSync(G.repoDir('usr_out'), { recursive: true });
  // All three signed in when GitHub goes: none of them may go with it.
  write(M.signInFile('usr_out', 'codex'), { tokens: { access_token: 'MINE4' } });
  write(M.signInFile('usr_out', 'grok'), { version: 1, credential_pool: { 'xai-oauth': [{ id: 'b' }] } });
  assert.deepEqual(M.MODEL_PROVIDERS.map((p) => M.signedIn('usr_out', p)), [true, true, true]);
  await G.disconnect('usr_out');
  assert.equal(fs.existsSync(G.ghDir('usr_out')), false, 'GitHub is gone');
  assert.equal(fs.existsSync(G.repoDir('usr_out')), false);
  assert.deepEqual(M.MODEL_PROVIDERS.map((p) => M.signedIn('usr_out', p)), [true, true, true], 'Claude, ChatGPT and Grok all stay');
  G.setRunnerForTests(null);
});
