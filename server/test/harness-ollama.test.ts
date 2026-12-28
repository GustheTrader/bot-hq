import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureOllamaHarness, ollamaHarnessEnv } from '../src/harness-ollama.js';
import { OLLAMA_CLOUD_ORIGIN } from '../src/ollama-models.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ollama-'));

test('each harness config gets the Ollama mix and the dated default, without a key in the file', () => {
  const dirs = {
    HOME: path.join(tmp, 'home'),
    CODEX_HOME: path.join(tmp, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
    PI_CODING_AGENT_DIR: path.join(tmp, 'pi'),
    DSH_HOME: path.join(tmp, 'dsh'),
    OPENCODE_CONFIG: path.join(tmp, 'opencode', 'opencode.json'),
  };
  for (const harness of ['pi', 'opencode', 'codex', 'claude-code', 'deepseek'] as const) {
    ensureOllamaHarness(harness, dirs, null, true);
  }

  const pi = JSON.parse(fs.readFileSync(path.join(dirs.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
  assert.equal(pi.providers['ollama-cloud'].apiKey, '$OLLAMA_API_KEY');
  assert.ok(pi.providers['ollama-cloud'].models.some((m: { id: string }) => m.id === 'deepseek-v4.1-flash:1214'));
  const piSettings = JSON.parse(fs.readFileSync(path.join(dirs.PI_CODING_AGENT_DIR, 'settings.json'), 'utf8'));
  assert.equal(piSettings.defaultProvider, 'ollama-cloud');
  assert.equal(piSettings.defaultModel, 'deepseek-v4.1-flash:1214');

  const oc = JSON.parse(fs.readFileSync(dirs.OPENCODE_CONFIG, 'utf8'));
  assert.equal(oc.model, 'ollama-cloud/deepseek-v4.1-flash:1214');
  assert.ok(oc.provider['ollama-cloud'].models['deepseek-v4-pro:0813']);

  const codex = fs.readFileSync(path.join(dirs.CODEX_HOME, 'config.toml'), 'utf8');
  assert.match(codex, /model_provider = "ollama-cloud"/);
  assert.match(codex, /model = "deepseek-v4.1-flash:1214"/);
  assert.match(codex, /env_key = "OLLAMA_API_KEY"/);
  assert.doesNotMatch(codex, /sk-|Bearer /);

  const claude = JSON.parse(fs.readFileSync(path.join(dirs.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  assert.equal(claude.model, 'deepseek-v4.1-flash:1214');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, OLLAMA_CLOUD_ORIGIN);
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, undefined);

  const dsh = fs.readFileSync(path.join(dirs.DSH_HOME, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8');
  assert.match(dsh, /deepseek-v4.1-flash:1214/);
  assert.match(dsh, /apiKeyEnv: OLLAMA_API_KEY/);
  assert.doesNotMatch(dsh, /sk-/);
});

test('a linked shared config is copied before Ollama is written, and a later non-Ollama model drops the default', () => {
  const shared = path.join(tmp, 'shared-pi');
  const own = path.join(tmp, 'bot-pi');
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(shared, 'settings.json'), JSON.stringify({ theme: 'dark' }));
  fs.symlinkSync(path.join(shared, 'settings.json'), path.join(own, 'settings.json'));
  ensureOllamaHarness('pi', { PI_CODING_AGENT_DIR: own }, null, true);
  assert.equal(fs.lstatSync(path.join(own, 'settings.json')).isSymbolicLink(), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'settings.json'), 'utf8')).defaultProvider, undefined, 'the shared file stays untouched');
  ensureOllamaHarness('pi', { PI_CODING_AGENT_DIR: own }, 'gpt-5', false);
  const settings = JSON.parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'));
  assert.equal(settings.defaultProvider, undefined);
  assert.equal(settings.theme, 'dark');
});

test('the process environment carries the key, and Claude Code gets the Anthropic-compatible endpoint only for an Ollama turn', () => {
  const key = 'ollama-test-key-not-real';
  const on = ollamaHarnessEnv('claude-code', key, null);
  assert.equal(on.OLLAMA_API_KEY, key);
  assert.equal(on.ANTHROPIC_BASE_URL, 'https://ollama.com');
  assert.equal(on.ANTHROPIC_AUTH_TOKEN, key);
  assert.equal(on.ANTHROPIC_MODEL, 'deepseek-v4.1-flash:1214');
  const off = ollamaHarnessEnv('claude-code', key, 'sonnet');
  assert.deepEqual(off, {}, 'a native Claude turn does not receive the Ollama billing key');
  assert.equal(off.ANTHROPIC_BASE_URL, undefined);
  assert.deepEqual(ollamaHarnessEnv('gemini', key, null), {});
  assert.deepEqual(ollamaHarnessEnv('codex', '', null), {});
});

test('DeepSeek Harness keeps custom cordis.patch.yml settings when Ollama is written', () => {
  const home = path.join(tmp, 'dsh-custom');
  const patch = path.join(home, 'profiles', 'acp', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(patch, '- id: custom-plugin\n  name: keep-me\n');
  ensureOllamaHarness('deepseek', { DSH_HOME: home }, null, true);
  const text = fs.readFileSync(patch, 'utf8');
  assert.match(text, /custom-plugin/);
  assert.match(text, /keep-me/);
  assert.match(text, /bothq-ollama/);
  assert.match(text, /deepseek-v4.1-flash:1214/);
  ensureOllamaHarness('deepseek', { DSH_HOME: home }, 'deepseek-chat', false);
  const native = fs.readFileSync(patch, 'utf8');
  assert.match(native, /keep-me/);
  assert.doesNotMatch(native, /id: acp-server/);
});
