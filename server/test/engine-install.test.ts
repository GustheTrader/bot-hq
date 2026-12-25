import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-install-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const { hermesRoot, isInstalling } = await import('../src/engine.js');

test('homes under <root>/profiles share that root; any other home is its own', () => {
  assert.equal(hermesRoot(path.join(tmp, 'agents', 'profiles', 'bot_a')), path.join(tmp, 'agents'));
  assert.equal(hermesRoot(path.join(tmp, 'engines', 'bot_a')), path.join(tmp, 'engines', 'bot_a'));
});

test('an install in the shared root counts for every bot under it, and only while it runs', () => {
  const a = path.join(tmp, 'agents', 'profiles', 'bot_a');
  const alone = path.join(tmp, 'engines', 'bot_a');
  const marker = path.join(tmp, 'agents', '.hermes-update-in-progress');
  fs.mkdirSync(a, { recursive: true });
  assert.equal(isInstalling(a), false);
  fs.writeFileSync(marker, `${process.pid}\n1798045075\n`);
  assert.equal(isInstalling(a), true);
  assert.equal(isInstalling(alone), false);
  fs.rmSync(marker);
  assert.equal(isInstalling(a), false);
});

test('a marker left behind by an installer that is gone does not hold bots up', () => {
  const home = path.join(tmp, 'left', 'profiles', 'bot_a');
  const marker = path.join(tmp, 'left', '.hermes-update-in-progress');
  fs.mkdirSync(home, { recursive: true });
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(marker, `${gone}\n1798045075\n`);
  assert.equal(isInstalling(home), false);
  fs.writeFileSync(marker, '');
  assert.equal(isInstalling(home), true);
  fs.utimesSync(marker, new Date(0), new Date(0));
  assert.equal(isInstalling(home), false);
});
