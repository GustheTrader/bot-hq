import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-home-'));
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
// A stand-in for the signed-in root config, so the test does not need real credentials.
const shared = path.join(tmp, 'shared');
for (const dir of ['codex', 'claude', 'pi']) fs.mkdirSync(path.join(shared, dir), { recursive: true });
fs.writeFileSync(path.join(shared, 'codex', 'auth.json'), '{"token":"x"}');
fs.writeFileSync(path.join(shared, 'claude', '.credentials.json'), '{"token":"x"}');
fs.writeFileSync(path.join(shared, 'pi', 'auth.json'), '{"token":"x"}');
fs.mkdirSync(path.join(shared, 'pi', 'skills'), { recursive: true });
fs.writeFileSync(path.join(shared, 'claude.json'), '{}');
fs.writeFileSync(path.join(shared, '.gitconfig'), '[user]\n\temail = jeffgus@gmail.com\n');
process.env.HOME = shared;
process.env.CODEX_HOME = path.join(shared, 'codex');
process.env.CLAUDE_CONFIG_DIR = path.join(shared, 'claude');
process.env.PI_CODING_AGENT_DIR = path.join(shared, 'pi');

const { db, now } = await import('../src/db.js');
const { botEnvDirs, harnessForTurn, harnessTurn } = await import('../src/harness.js');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_owner', 'owner@example.com', 'owner', now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_out', 'out@example.com', 'out', now());
db.prepare('INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('bot_owner', 'usr_owner', 'owner', 'primary', now(), now());
db.prepare('INSERT INTO bots(id,user_id,name,engine,harness,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('bot_out', 'usr_out', 'out', 'managed', 'claude-code', now(), now());

test('each bot gets its own home and config dirs', () => {
  const a = botEnvDirs('bot_a');
  const b = botEnvDirs('bot_b');
  assert.notEqual(a.HOME, b.HOME);
  assert.notEqual(a.CLAUDE_CONFIG_DIR, b.CLAUDE_CONFIG_DIR);
  assert.ok(a.HOME.startsWith(path.join(tmp, 'homes')));
  for (const d of Object.values(a)) {
    const dir = d.endsWith('.json') ? path.dirname(d) : d;
    assert.ok(fs.statSync(dir).isDirectory(), `${d} is not under a directory`);
  }
  assert.equal(path.basename(path.dirname(a.OPENCODE_CONFIG)), 'opencode');
  assert.equal(path.basename(a.OPENCODE_CONFIG), 'opencode.json');
  assert.equal(path.basename(a.DSH_HOME), 'dsh');
});

test('credentials are symlinked in, not copied, and sessions stay private', () => {
  const a = botEnvDirs('bot_a');
  const auth = path.join(a.CLAUDE_CONFIG_DIR, '.credentials.json');
  assert.ok(fs.lstatSync(auth).isSymbolicLink());
  assert.equal(fs.readFileSync(auth, 'utf8'), '{"token":"x"}');
  const piSkills = path.join(a.PI_CODING_AGENT_DIR, 'skills');
  assert.ok(fs.lstatSync(piSkills).isSymbolicLink());
  const gitconfig = path.join(a.HOME, '.gitconfig');
  assert.ok(fs.lstatSync(gitconfig).isSymbolicLink(), 'git identity is linked into the bot home');
  // Transcript dirs are not shared.
  assert.ok(!fs.existsSync(path.join(a.CLAUDE_CONFIG_DIR, 'projects')));
  assert.ok(!fs.existsSync(path.join(a.HOME, '.claude')));
});

test('an outside-account bot saved on Claude Code falls back to Hermes when it has no plan of its own', async () => {
  assert.equal(harnessForTurn('usr_out', 'claude-code').harness, 'hermes');
  assert.match(harnessForTurn('usr_out', 'claude-code').refusal ?? '', /model plan of your own/);
  assert.equal(harnessForTurn('usr_owner', 'claude-code').harness, 'claude-code');
  await assert.rejects(async () => {
    for await (const _ of harnessTurn({ botId: 'bot_out', harness: 'claude-code', screenId: null, conversation: 'c', input: 'hi', instructions: '', signal: new AbortController().signal })) { /* refused before a process starts */ }
  }, /model plan of your own/);
});

test('BH_BOT_HOME=shared still isolates each bot home before Ollama is written', async () => {
  process.env.BH_BOT_HOME = 'shared';
  const mod = await import(`../src/harness.js?shared=${Date.now()}`);
  const dirs = mod.botEnvDirs('bot_c');
  assert.ok(dirs.HOME);
  assert.notEqual(dirs.HOME, process.env.HOME);
  assert.equal(path.basename(path.dirname(dirs.HOME)), 'bot_c');
  assert.notEqual(dirs.CODEX_HOME, process.env.CODEX_HOME);
  assert.notEqual(dirs.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
  assert.equal(mod.harnessForTurn('usr_out', 'claude-code').harness, 'hermes');
  assert.match(mod.harnessForTurn('usr_out', 'opencode').refusal ?? '', /run on Hermes/);
  assert.equal(mod.harnessForTurn('usr_owner', 'claude-code').harness, 'claude-code');
  delete process.env.BH_BOT_HOME;
});
