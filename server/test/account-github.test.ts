import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A pretend computer: the owner's sign-ins live under a temporary HOME, bot homes under BH_HOME_ROOT.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'account-github-test-'));
const ownerHome = path.join(tmp, 'owner');
fs.mkdirSync(path.join(ownerHome, '.claude', 'skills'), { recursive: true });
fs.mkdirSync(path.join(ownerHome, '.config', 'gh'), { recursive: true });
fs.mkdirSync(path.join(ownerHome, '.ssh'), { recursive: true });
fs.writeFileSync(path.join(ownerHome, '.claude', '.credentials.json'), '{"owner":"claude sign-in"}');
fs.writeFileSync(path.join(ownerHome, '.gitconfig'), '[user]\n\tname = owner\n');
fs.writeFileSync(path.join(ownerHome, '.git-credentials'), 'https://owner:x@github.com\n');

process.env.HOME = ownerHome;
process.env.CLAUDE_CONFIG_DIR = path.join(ownerHome, '.claude');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ALLOWED_EMAILS = '';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
await import('../src/github-backup.js'); // creates the github_backups table
const { accountGhDir, useAccountGithub } = await import('../src/account-github.js');
const { botEnvDirs, harnessRefusalFor } = await import('../src/harness.js');
const { publicTemplates } = await import('../src/bot-templates.js');
const { api } = await import('../src/routes.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const bot = (id: string, userId: string, engine: string | null) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, id, now(), now());
  if (engine) db.prepare('UPDATE bots SET engine=? WHERE id=?').run(engine, id);
};
user('usr_owner'); bot('bot_thoth', 'usr_owner', 'primary'); bot('bot_owned', 'usr_owner', 'managed');
user('usr_out'); bot('bot_out', 'usr_out', 'managed');

const isLink = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

test('a bot of the owner keeps the computer’s sign-ins', () => {
  const d = botEnvDirs('bot_owned');
  assert.equal(isLink(path.join(d.CLAUDE_CONFIG_DIR, '.credentials.json')), true);
  assert.equal(fs.realpathSync(path.join(d.HOME, '.config', 'gh')), fs.realpathSync(path.join(ownerHome, '.config', 'gh')));
  assert.equal(isLink(path.join(d.HOME, '.git-credentials')), true);
});

test('a bot of another account gets skills but none of the owner’s sign-ins, and its own GitHub', () => {
  const d = botEnvDirs('bot_out');
  assert.equal(fs.existsSync(path.join(d.CLAUDE_CONFIG_DIR, '.credentials.json')), false, 'no Claude sign-in');
  assert.equal(isLink(path.join(d.CLAUDE_CONFIG_DIR, 'skills')), true, 'skills are shared');
  for (const rel of ['.git-credentials', '.ssh']) assert.equal(fs.existsSync(path.join(d.HOME, rel)), false, rel);
  assert.equal(fs.realpathSync(path.join(d.HOME, '.config', 'gh')), fs.realpathSync(accountGhDir('usr_out')), 'gh is the account’s own');
  const git = fs.readFileSync(path.join(d.HOME, '.gitconfig'), 'utf8');
  assert.match(git, /helper = !gh auth git-credential/);
  assert.doesNotMatch(git, /name = owner/, 'not the owner’s git identity');
});

test('links to the owner’s identity left in a home from before are removed', () => {
  const home = path.join(tmp, 'old-home');
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.symlinkSync(path.join(ownerHome, '.ssh'), path.join(home, '.ssh'));
  fs.symlinkSync(path.join(ownerHome, '.gitconfig'), path.join(home, '.gitconfig'));
  fs.symlinkSync(path.join(ownerHome, '.config', 'gh'), path.join(home, '.config', 'gh'));
  db.prepare("INSERT INTO github_backups(user_id, account) VALUES ('usr_out', 'out-dev') ON CONFLICT(user_id) DO UPDATE SET account=excluded.account").run();
  useAccountGithub(home, 'usr_out');
  assert.equal(fs.existsSync(path.join(home, '.ssh')), false);
  assert.equal(isLink(path.join(home, '.gitconfig')), false);
  assert.match(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), /name = out-dev\n\temail = out-dev@users\.noreply\.github\.com/);
  assert.equal(fs.realpathSync(path.join(home, '.config', 'gh')), fs.realpathSync(accountGhDir('usr_out')));
  assert.equal(fs.readFileSync(path.join(ownerHome, '.gitconfig'), 'utf8'), '[user]\n\tname = owner\n', 'the owner’s own file is untouched');
});

test('another account’s bots stay on Hermes; the owner may switch', () => {
  assert.match(harnessRefusalFor('usr_out', 'claude-code') ?? '', /model plan of your own/);
  assert.equal(harnessRefusalFor('usr_out', 'hermes'), null);
  assert.equal(harnessRefusalFor('usr_owner', 'claude-code'), null);
});

test('the technical templates ask for GitHub first', () => {
  const pub = new Map(publicTemplates().map((t) => [t.id, t]));
  assert.equal(pub.get('software-factory')!.needsGithub, true);
  assert.equal(pub.get('product-engineer')!.needsGithub, true);
  assert.equal(pub.get('home-dispatch-lead')!.needsGithub, false);
  assert.deepEqual(pub.get('software-factory')!.worksWith, ['GitHub']);
});

test('another account cannot make a GitHub bot before connecting its own GitHub', async () => {
  const signIn = new Hono();
  signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
  const cookie = (await signIn.request('/usr_out')).headers.get('set-cookie')!.split(';')[0];
  const headers = { cookie, 'content-type': 'application/json' };

  const r = await api.request('/bots', { method: 'POST', headers, body: JSON.stringify({ template: 'software-factory', inputs: { repo: 'acme/shop', area: 'checkout' } }) });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /Connect your GitHub account first/);

  const s = await api.request('/github-account', { headers });
  assert.deepEqual(await s.json(), { computer: false, connected: null, device: { state: 'idle' } });
});
