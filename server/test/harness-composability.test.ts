import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-compose-'));
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'compose.db');
process.env.MAX_BOTS = '8';
process.env.ALLOWED_EMAILS = '';
process.env.HIDDEN_HARNESSES = '';
process.env.PROVIDER_KEYS_FILE = path.join(tmp, 'provider-keys.json');
process.env.DATA_DIR = tmp;
process.env.ENGINES_DIR = path.join(tmp, 'engines');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, 'hermes');
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.LOCAL_SCREENS_DIR = path.join(tmp, 'screens');
process.env.HERMES_BIN = path.join(tmp, 'no-hermes');
process.env.HERMES_URL = 'http://127.0.0.1:9';
fs.mkdirSync(process.env.HERMES_HOME_PRIMARY, { recursive: true });
fs.mkdirSync(process.env.ENGINES_DIR, { recursive: true });

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { findOrCreateUser, createBot } = await import('../src/routes.js');
const { createSubagent } = await import('../src/agent/subagents.js');
const { ownsComputer } = await import('../src/computer-owner.js');
const { hermesTurnFields } = await import('../src/ollama-models.js');
const { computerOllamaKey, storeKey } = await import('../src/provider-keys.js');

test('an owner bot starts on Ollama Cloud, and an outside bot stays on the free model', () => {
  const owner = findOrCreateUser('owner-compose@example.com', 'Owner');
  const outside = findOrCreateUser('out-compose@example.com', 'Out');
  assert.equal(ownsComputer(owner.id), true);
  assert.equal(ownsComputer(outside.id), false);
  const ownerBot = db.prepare('SELECT provider, model FROM bots WHERE user_id=? AND is_primary=1').get(owner.id) as { provider: string; model: string };
  const outBot = db.prepare('SELECT provider, model FROM bots WHERE user_id=? AND is_primary=1').get(outside.id) as { provider: string; model: string };
  assert.equal(ownerBot.provider, 'ollama-cloud');
  assert.equal(ownerBot.model, 'deepseek-v4.1-flash:1214');
  assert.deepEqual(outBot, { provider: 'hq-free', model: 'deepseek-v4.1-flash:1214' });
});

test('an outside subagent with no provider does not get the Ollama default', () => {
  const outside = (db.prepare("SELECT id FROM users WHERE email='out-compose@example.com'").get() as { id: string }).id;
  const parent = (db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(outside) as { id: string }).id;
  const sub = createSubagent(parent, 'check isolation');
  const row = db.prepare('SELECT provider, model, user_id FROM bots WHERE id=?').get(sub.id) as { provider: string | null; model: string | null; user_id: string };
  assert.equal(row.provider, null);
  assert.equal(ownsComputer(row.user_id), false);
  assert.deepEqual(hermesTurnFields(row.provider, row.model, ownsComputer(row.user_id)), { model: 'hermes-agent' });
});

test('an owner subagent with no provider still defaults to Ollama Cloud', () => {
  const owner = (db.prepare("SELECT id FROM users WHERE email='owner-compose@example.com'").get() as { id: string }).id;
  const parent = (db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(owner) as { id: string }).id;
  const sub = createSubagent(parent, 'owner helper');
  const row = db.prepare('SELECT provider, model, user_id FROM bots WHERE id=?').get(sub.id) as { provider: string | null; model: string | null; user_id: string };
  assert.equal(row.provider, null);
  assert.deepEqual(hermesTurnFields(row.provider, row.model, ownsComputer(row.user_id)), { model: 'deepseek-v4.1-flash:1214', provider: 'ollama-cloud' });
});

test('creating another owner bot keeps the Ollama default, and a later key removal is honored', () => {
  const owner = (db.prepare("SELECT id FROM users WHERE email='owner-compose@example.com'").get() as { id: string }).id;
  const extra = createBot(owner, { name: 'Second' });
  assert.equal(extra.provider, 'ollama-cloud');
  assert.equal(extra.model, 'deepseek-v4.1-flash:1214');
  storeKey('ollama-cloud', 'saved-compose-key');
  assert.equal(computerOllamaKey(), 'saved-compose-key');
  storeKey('ollama-cloud', null);
  const previous = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = 'env-compose-key';
  try { assert.equal(computerOllamaKey(), ''); }
  finally {
    if (previous === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = previous;
  }
});
