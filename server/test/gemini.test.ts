import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-test-'));
const ownerHome = path.join(tmp, 'owner');
fs.mkdirSync(ownerHome, { recursive: true });
process.env.HOME = ownerHome;
process.env.GEMINI_CLI_HOME = ownerHome;
process.env.CLAUDE_CONFIG_DIR = path.join(ownerHome, '.claude');
process.env.CODEX_HOME = path.join(ownerHome, '.codex');
process.env.HERMES_HOME_PRIMARY = path.join(ownerHome, '.hermes');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.PROVIDER_KEYS_FILE = path.join(tmp, 'provider-keys.json');
process.env.GEMINI_API_KEY = 'OWNERGEMINIKEY'; process.env.GOOGLE_API_KEY = 'OWNERGEMINIKEY';
process.env.XAI_API_KEY = 'OWNERXAIKEY'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ALLOWED_EMAILS = '';
process.env.HIDDEN_HARNESSES = '';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const K = await import('../src/account-keys.js');
const M = await import('../src/user-models.js');
const G = await import('../src/gemini-login.js');
const { harnessRefusalFor, botEnvDirs, geminiAuthFor, HARNESSES } = await import('../src/harness.js');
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
const selected = (home: string) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'))?.security?.auth?.selectedType ?? null; } catch { return null; } };

test('Gemini CLI is a harness, and Google a sign-in, with the owner’s in the computer’s own folder', () => {
  assert.deepEqual(HARNESSES.find((h) => h.id === 'gemini')?.command, ['gemini', '--acp']);
  assert.ok(M.MODEL_PROVIDERS.includes('gemini'));
  assert.equal(M.signInFile('usr_owner', 'gemini'), path.join(ownerHome, '.gemini', 'oauth_creds.json'));
  assert.equal(M.signInFile('usr_out', 'gemini'), path.join(tmp, 'accounts', 'usr_out', 'models', 'gemini', '.gemini', 'oauth_creds.json'));
  const g = M.status('usr_out').find((m) => m.provider === 'gemini')!;
  assert.equal(g.name, 'Google Gemini');
  assert.equal(g.signedIn, false);
});

test('an account runs Gemini CLI on its own Google sign-in or Gemini key, never the owner’s', () => {
  assert.match(harnessRefusalFor('usr_out', 'gemini') ?? '', /Sign in with Google, or add a Gemini API key/);
  assert.equal(harnessRefusalFor('usr_owner', 'gemini'), null);
  K.setAccountKey('usr_out', 'gemini', 'AIzaACCOUNTGEMINI');
  assert.equal(harnessRefusalFor('usr_out', 'gemini'), null);
  assert.deepEqual(K.harnessKeyEnv('usr_out', 'gemini', { claude: false, codex: false, gemini: false }), { GEMINI_API_KEY: 'AIzaACCOUNTGEMINI' }, 'GEMINI_API_KEY only: GOOGLE_API_KEY beside it turns Gemini CLI to Vertex AI');
  assert.deepEqual(K.harnessKeyEnv('usr_out', 'gemini', { claude: false, codex: false, gemini: true }), {}, 'signed in with Google: the key is left out');
  assert.equal(K.harnessKeyEnv(null, 'gemini', { claude: true, codex: true, gemini: false }).GEMINI_API_KEY, 'OWNERGEMINIKEY', 'the owner’s Gemini CLI reads the computer’s key');
  K.setAccountKey('usr_out', 'gemini', null);
  write(M.signInFile('usr_out', 'gemini'), { refresh_token: 'MINE', access_token: 'x' });
  assert.equal(M.signedIn('usr_out', 'gemini'), true);
  assert.equal(harnessRefusalFor('usr_out', 'gemini'), null);
});

test('Google sign-in is only selected where one is saved, so Gemini CLI never starts a sign-in of its own in a bot', () => {
  const home = path.join(tmp, 'auth-check');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ ui: { theme: 'mine' }, security: { auth: { selectedType: 'oauth-personal' } } }));
  geminiAuthFor(home, false);
  assert.equal(selected(home), null, 'nothing saved, no key: neither');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')).ui.theme, 'mine', 'other settings stay');
  geminiAuthFor(home, true);
  assert.equal(selected(home), 'gemini-api-key');
  write(G.geminiCredsFile(home), { refresh_token: 'x' });
  geminiAuthFor(home, true);
  assert.equal(selected(home), 'oauth-personal');
});

test('a bot of another account sees only its account’s Google sign-in', { skip: process.platform === 'win32' }, () => {
  write(path.join(ownerHome, '.gemini', 'oauth_creds.json'), { refresh_token: 'OWNER' });
  const own = botEnvDirs('bot_thoth', null);
  assert.equal(fs.realpathSync(G.geminiCredsFile(own.GEMINI_CLI_HOME)), fs.realpathSync(path.join(ownerHome, '.gemini', 'oauth_creds.json')));
  const theirs = botEnvDirs('bot_out', 'usr_out');
  assert.equal(fs.realpathSync(G.geminiCredsFile(theirs.GEMINI_CLI_HOME)), fs.realpathSync(M.signInFile('usr_out', 'gemini')), 'the account’s own, not the owner’s');
  fs.rmSync(M.signInFile('usr_out', 'gemini'));
  const after = botEnvDirs('bot_out', 'usr_out');
  assert.equal(fs.existsSync(G.geminiCredsFile(after.GEMINI_CLI_HOME)), false, 'signed out: none, and still never the owner’s');
});

test('the finish route takes a code for Claude or Google and nothing else', async () => {
  const out = await cookieFor('usr_out');
  const post = (p: string, body: object) => api.request(`/me/models/${p}/finish`, { method: 'POST', headers: { cookie: out, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('codex', { code: 'abc' })).status, 400);
  const r = await post('gemini', { code: '4/0AbcdefghijklmnopQRSTUV' });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /No Google sign-in is waiting/);
});
