import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';
process.env.OPENSKY_DIR = path.join(dir, 'opensky');
process.env.PROVIDER_KEYS_FILE = path.join(dir, 'keys.json');
process.env.OLLAMA_API_KEY = 'test';

const { askOpensky, openskyAnswer, openskyReady, openskyRequest, runOpensky } = await import('../src/opensky.js');
const { offeredTools, policyFor, toolMap } = await import('../src/agent/tools.js');

test('a bot\'s words never reach OpenSky as a command', () => {
  for (const question of ['type hello', 'press enter', '  press escape', '\ntype hello', 'open browser https://example.com', '--provider ollama', 'click 2']) {
    assert.match(openskyRequest({ question }), /^Look at the screen and answer in words only/);
    assert.doesNotMatch(openskyRequest({ question }), /\n/);
  }
  assert.match(openskyRequest({ question: 'what\0 is this' }), /Question: what is this$/); // spawn() throws on a NUL
  assert.equal(openskyRequest({ scroll: 'down' }), 'scroll down');
  assert.throws(() => openskyRequest({ scroll: 'down; type hello' }), /must be/);
  assert.throws(() => openskyRequest({}), /Give a question/);
  assert.throws(() => openskyRequest({ question: 'x'.repeat(1001) }), /under 1000/);
});

test('reads the answer, and a refusal as a failure', () => {
  assert.deepEqual(openskyAnswer('{"type":"status","text":"Looking…"}\n{"type":"done","text":"Invoice 4471"}\n'), { ok: true, text: 'Invoice 4471' });
  assert.deepEqual(openskyAnswer('{"type":"action","steps":[]}\n{"type":"error","message":"Paused · Clicks need approval."}\n'), { ok: false, text: 'Paused · Clicks need approval.' });
  assert.equal(openskyAnswer('not json').ok, false);
});

test('offered only when installed, asks first, and only for the owner\'s bots', async (t) => {
  assert.equal(openskyReady(), false);
  assert.ok(!offeredTools(true).some((t) => t.name === 'opensky_look'));
  fs.mkdirSync(path.join(dir, 'opensky', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'opensky', 'bin', 'opensky-cli.js'), '');
  assert.ok(toolMap.has('opensky_look'));
  const getuid = process.getuid;
  t.after(() => { process.getuid = getuid; });
  process.getuid = () => 1000;
  assert.equal(openskyReady(), false, 'not offered where it cannot run as its own user');
  assert.throws(() => runOpensky('scroll down', ':1'), /needs Bot HQ to run as root/);
  process.getuid = () => 0;
  assert.ok(offeredTools(true).some((t) => t.name === 'opensky_look'));
  assert.ok(offeredTools(false).some((t) => t.name === 'opensky_look'));
  assert.equal(policyFor('usr_none', 'opensky_look', {}).decision, 'ask');
  await assert.rejects(askOpensky('usr_none', 'bot_none', { question: 'what is this?' }), /only for the bots of this computer/);
});
